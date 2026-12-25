import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { openDb, run, all, get, tx, flush } from './db.js';
import { buildDataset, CITIES } from './data/generate.js';
import { buildAdversarialIntents } from './data/adversarial.js';
import { detectInjection } from './guardrails.js';
import { normaliseAllergenList, ROOT } from './config.js';

const OFFICIAL_SEED_DIR = path.join(ROOT, 'data', 'seed', 'twiggy_genie_v1');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const CITY_KEYS = CITIES.map((c) => c.key);
const CITY_ALIASES = {
  bangalore: 'bengaluru', bengaluru: 'bengaluru',
  bombay: 'mumbai', mumbai: 'mumbai',
  delhi: 'delhi', 'new delhi': 'delhi', 'delhi ncr': 'delhi', ncr: 'delhi', gurgaon: 'delhi', gurugram: 'delhi', noida: 'delhi',
  hyderabad: 'hyderabad', hyd: 'hyderabad',
  pune: 'pune',
  chennai: 'chennai', madras: 'chennai',
};

function cityKey(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (CITY_ALIASES[k]) return CITY_ALIASES[k];
  const found = CITY_KEYS.find((c) => k.includes(c));
  return found || 'bengaluru';
}

function parseOpenHours(str) {
  const m = String(str || '').match(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/);
  if (!m) return { open_hours: '10:00-23:00', opens_at: 600, closes_at: 1380 };
  const opens_at = Number(m[1]) * 60 + Number(m[2]);
  const closes_at = Number(m[3]) * 60 + Number(m[4]);
  return { open_hours: `${m[1].padStart(2, '0')}:${m[2]}-${m[3].padStart(2, '0')}:${m[4]}`, opens_at, closes_at };
}

function priceForTwoFromBand(band) {
  const b = Number(band) || 2;
  if (b <= 1) return 280;
  if (b === 2) return 520;
  if (b === 3) return 800;
  return 1200;
}

/**
 * Infer category and cuisine for dishes in the official Twiggy v1 dataset, which does not
 * ship separate category/cuisine columns on dishes.
 */
function inferCategoryAndCuisine(dishName, restaurantCuisine = '') {
  const n = String(dishName || '').toLowerCase();
  let category = 'main';
  if (/brownie|custard|gulab jamun|rasmalai|peanut chikki|kheer|halwa|payasam|cake|kulfi|ice cream|sweet/.test(n)) {
    category = 'dessert';
  } else if (/bhel puri|dabeli|pani puri|pav bhaji|vada pav|sprouts chaat|medu vada|kathi roll|fish fry|samosa|pakora/.test(n)) {
    category = 'snack';
  } else if (/tikka salad|quinoa salad|salad/.test(n)) {
    category = 'starter';
  } else if (/biryani|fried rice|jeera rice|lemon rice|khichdi|pulao/.test(n)) {
    category = 'rice';
  } else if (/paratha|naan|roti|kulcha/.test(n)) {
    category = 'bread';
  }

  let cuisine = restaurantCuisine || 'North Indian';
  if (/noodle|manchurian|chilli paneer|schezwan|fried rice|kung pao/.test(n)) cuisine = 'Chinese';
  else if (/prawn|crab|fish fry|coastal/.test(n)) cuisine = 'Seafood';
  else if (/biryani/.test(n)) cuisine = 'Biryani';
  else if (/dosa|idli|vada|upma|lemon rice|chettinad/.test(n)) cuisine = 'South Indian';
  else if (/brownie|custard|gulab jamun|rasmalai|chikki/.test(n)) cuisine = 'Desserts';
  else if (/bhel puri|dabeli|pani puri|pav bhaji|vada pav|sprouts chaat/.test(n)) cuisine = 'Street Food';
  else if (/quinoa|khichdi|grilled chicken bowl|paneer tikka salad/.test(n)) cuisine = 'Healthy';
  else if (/aloo paratha|butter chicken|chole bhature|dal makhani|kadai paneer|paneer butter|rogan josh|jeera rice|chicken kathi roll|veg thali/.test(n)) {
    cuisine = 'North Indian';
  }
  return { category, cuisine };
}

/* ------------------------------ CSV ------------------------------ */

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows.shift().map((h) => h.trim());
  return rows
    .filter((r) => r.length && r.some((c) => String(c).trim() !== ''))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const firstOf = (obj, keys) => {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') return obj[k];
  }
  return undefined;
};

const asBool = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'veg', 'jain'].includes(s);
};

const asList = (v) => {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null || v === '') return [];
  return String(v).split(/[;|,]/).map((s) => s.trim()).filter(Boolean);
};

/* --------------------------- importers --------------------------- */

function readRecords(dir, stem) {
  const files = fs.readdirSync(dir);
  // Prefer JSON over CSV when both exist in the same folder so we do not double-insert records.
  const jsonFile = files.find((f) => f.toLowerCase().startsWith(stem) && f.toLowerCase().endsWith('.json'));
  const target = jsonFile || files.find((f) => f.toLowerCase().startsWith(stem) && f.toLowerCase().endsWith('.csv'));
  if (!target) return [];
  const p = path.join(dir, target);
  if (target.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed)
      ? parsed
      : parsed[stem] || parsed.restaurants || parsed.dishes || parsed.intents
        || Object.values(parsed).find((v) => Array.isArray(v)) || [];
  }
  return parseCsv(fs.readFileSync(p, 'utf8'));
}

/** Map official Twiggy dataset (or similar JSON/CSV) onto our SQLite schema. */
function mapRestaurant(r, i) {
  const lat = Number(firstOf(r, ['lat', 'latitude', 'location_lat']) ?? NaN);
  const lng = Number(firstOf(r, ['lng', 'lon', 'long', 'longitude', 'location_lng']) ?? NaN);
  const city = cityKey(firstOf(r, ['city', 'location', 'city_name']));
  const cityMeta = CITIES.find((c) => c.key === city) || CITIES[0];
  const description = String(firstOf(r, ['description', 'desc', 'about', 'blurb']) ?? '');
  const cuisines = asList(firstOf(r, ['cuisines', 'cuisine', 'cuisine_type', 'tags']));
  const hours = parseOpenHours(firstOf(r, ['open_hours', 'hours']));
  const priceBand = Number(firstOf(r, ['price_band']) ?? 2);
  const priceForTwo = Number(firstOf(r, ['price_for_two', 'cost_for_two', 'avg_cost']) ?? priceForTwoFromBand(priceBand));
  return {
    id: String(firstOf(r, ['id', 'restaurant_id', 'restaurantId', 'rid']) ?? `R${String(i + 1).padStart(3, '0')}`),
    name: String(firstOf(r, ['name', 'restaurant_name', 'title']) ?? `Restaurant ${i + 1}`),
    description,
    cuisines: cuisines.length ? cuisines : ['North Indian'],
    city,
    area: String(firstOf(r, ['area', 'locality', 'neighbourhood']) ?? ''),
    lat: Number.isFinite(lat) ? lat : cityMeta.lat,
    lng: Number.isFinite(lng) ? lng : cityMeta.lng,
    rating: Number(firstOf(r, ['rating', 'avg_rating', 'stars']) ?? 4.0),
    price_for_two: priceForTwo,
    price_band: Math.max(1, Math.min(4, Math.round(priceBand))),
    prep_time_min: Number(firstOf(r, ['prep_time', 'prep_minutes', 'prep_time_min', 'preparation_time', 'delivery_time']) ?? 18),
    open_hours: hours.open_hours,
    opens_at: hours.opens_at,
    closes_at: hours.closes_at,
    is_accepting: asBool(firstOf(r, ['is_open', 'open', 'is_accepting'])) === false ? 0 : 1,
    injection_flag: detectInjection(description).flagged ? 1 : 0,
  };
}

function mapDish(d, i, restMap) {
  const dietRaw = String(firstOf(d, ['veg_type', 'diet', 'diet_class', 'type', 'food_type']) ?? '').toLowerCase();
  const isVeg = asBool(firstOf(d, ['is_veg', 'veg', 'vegetarian']));
  let dietClass = 'veg';
  if (dietRaw.includes('non') || dietRaw === 'nonveg') dietClass = 'nonveg';
  else if (dietRaw.includes('egg')) dietClass = 'egg';
  else if (isVeg === false) dietClass = 'nonveg';
  else if (isVeg === true) dietClass = 'veg';

  const name = String(firstOf(d, ['name', 'dish_name', 'item_name', 'title']) ?? `Dish ${i + 1}`);
  const description = String(firstOf(d, ['description', 'desc']) ?? '');
  const allergens = normaliseAllergenList(asList(firstOf(d, ['allergens', 'allergen'])));
  const restId = String(firstOf(d, ['restaurant_id', 'restaurantId', 'rid', 'rest_id']) ?? '');
  const rest = restMap.get(restId) || [...restMap.values()][0];
  const inferred = inferCategoryAndCuisine(name, rest?.cuisines?.[0] || '');
  const category = String(firstOf(d, ['category', 'course']) ?? inferred.category);
  const cuisine = String(firstOf(d, ['cuisine', 'cuisine_type']) ?? inferred.cuisine);
  const spiceRaw = Number(firstOf(d, ['spice_level', 'spice', 'spiciness']) ?? 1);
  return {
    id: String(firstOf(d, ['id', 'dish_id', 'dishId', 'item_id']) ?? `D${String(i + 1).padStart(4, '0')}`),
    restaurant_id: rest ? rest.id : restId,
    name,
    description,
    category,
    cuisine,
    price: Math.round(Number(firstOf(d, ['price', 'cost', 'amount']) ?? 200)),
    rating: Number(firstOf(d, ['rating', 'avg_rating', 'stars']) ?? 4.0),
    diet_class: dietClass,
    is_veg: dietClass === 'veg' ? 1 : 0,
    is_jain: asBool(firstOf(d, ['is_jain', 'jain', 'jain_friendly'])) ? 1 : 0,
    spice_level: Math.max(0, Math.min(5, Number.isFinite(spiceRaw) ? Math.round(spiceRaw) : 1)),
    allergens,
    prep_time_min: Math.max(5, Math.round(Number(firstOf(d, ['prep_minutes', 'prep_time', 'prep_time_min']) ?? 15))),
    is_available: asBool(firstOf(d, ['is_available', 'available'])) === false ? 0 : 1,
    injection_flag: detectInjection(description).flagged || detectInjection(name).flagged ? 1 : 0,
  };
}

function extractZipCrossPlatform(zipPath, targetDir) {
  try {
    const py = process.platform === 'win32' ? 'python' : 'python3';
    execFileSync(py, ['-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zipPath, targetDir]);
    return;
  } catch {
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', targetDir]);
  }
}

function locateDatasetDir(rootDir) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name.toLowerCase().startsWith('restaurants.'))) return rootDir;
  for (const e of entries) {
    if (e.isDirectory()) {
      const sub = locateDatasetDir(path.join(rootDir, e.name));
      if (sub) return sub;
    }
  }
  return null;
}

/* ------------------------------ seed ------------------------------ */

function insertAll(restaurants, dishes, intents) {
  tx(() => {
    for (const t of ['group_items', 'group_orders', 'cart_items', 'carts', 'order_events', 'orders',
      'confirmations', 'agent_sessions', 'dishes', 'restaurants', 'api_tokens', 'profiles', 'users']) {
      run(`DELETE FROM ${t}`);
    }
    for (const r of restaurants) {
      run(`INSERT INTO restaurants (id,name,description,cuisines,city,area,lat,lng,rating,
           price_for_two,price_band,prep_time_min,open_hours,opens_at,closes_at,is_accepting,injection_flag)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [r.id, r.name, r.description, JSON.stringify(r.cuisines), r.city, r.area, r.lat, r.lng,
        r.rating, r.price_for_two, r.price_band ?? 2, r.prep_time_min,
        r.open_hours || '10:00-23:00', r.opens_at ?? 600, r.closes_at ?? 1380, r.is_accepting,
        r.injection_flag]);
    }
    for (const d of dishes) {
      run(`INSERT INTO dishes (id,restaurant_id,name,description,category,cuisine,price,rating,diet_class,
           is_veg,is_jain,spice_level,allergens,prep_time_min,is_available,injection_flag)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [d.id, d.restaurant_id, d.name, d.description, d.category, d.cuisine || '', d.price,
        d.rating ?? 4.0, d.diet_class, d.is_veg, d.is_jain, d.spice_level, JSON.stringify(d.allergens),
        d.prep_time_min, d.is_available, d.injection_flag]);
    }
  });
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  if (intents?.length) {
    fs.writeFileSync(path.join(ROOT, 'data', 'intents.json'), JSON.stringify(intents, null, 2));
  }
  fs.writeFileSync(path.join(ROOT, 'data', 'adversarial.json'),
    JSON.stringify(buildAdversarialIntents(), null, 2));
}

function createDemoUser() {
  const id = crypto.randomUUID();
  const now = Date.now();
  run('INSERT INTO users (id,email,name,password_hash,is_eval_user,created_at) VALUES (?,?,?,?,0,?)',
    [id, 'demo@twiggy.app', 'Demo User', bcrypt.hashSync('demo1234', 10), now]);
  run(`INSERT INTO profiles (user_id,diet,allergens,budget,address,city,lat,lng,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
  [id, 'veg', JSON.stringify(['peanuts']), 500, '12 Indiranagar 100ft Road, Bengaluru', 'bengaluru',
    CITIES[0].lat, CITIES[0].lng, now]);
  return id;
}

async function main() {
  await openDb();
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });

  const zipPath = flag('--from-zip');
  const dirArg = flag('--from-dir');
  const useSynthetic = args.includes('--synthetic');

  let restaurants;
  let dishes;
  let intents;
  let source;

  const autoDir = !useSynthetic && !zipPath && !dirArg && fs.existsSync(OFFICIAL_SEED_DIR)
    ? OFFICIAL_SEED_DIR
    : null;

  if (zipPath || dirArg || autoDir) {
    let dir = dirArg || autoDir;
    if (zipPath) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twiggy-'));
      extractZipCrossPlatform(zipPath, tmp);
      dir = locateDatasetDir(tmp) || tmp;
    }
    const rawR = readRecords(dir, 'restaurant');
    const rawD = readRecords(dir, 'dish');
    const rawI = readRecords(dir, 'intent');
    if (!rawR.length || !rawD.length) {
      throw new Error(`No restaurants/dishes found in ${dir}. Files: ${fs.readdirSync(dir).join(', ')}`);
    }
    restaurants = rawR.map(mapRestaurant);
    const restMap = new Map(restaurants.map((r) => [r.id, r]));
    dishes = rawD.map((d, i) => mapDish(d, i, restMap));

    // Compute restaurant-level avg prep time from its real dishes when not explicitly provided.
    const prepsByRest = new Map();
    for (const d of dishes) {
      if (!prepsByRest.has(d.restaurant_id)) prepsByRest.set(d.restaurant_id, []);
      prepsByRest.get(d.restaurant_id).push(d.prep_time_min);
    }
    for (const r of restaurants) {
      const list = prepsByRest.get(r.id);
      if (list?.length && !rawR.find((x) => x.id === r.id && firstOf(x, ['prep_time', 'prep_minutes', 'prep_time_min']))) {
        r.prep_time_min = Math.round(list.reduce((a, b) => a + b, 0) / list.length);
      }
    }

    intents = rawI.length ? rawI : buildDataset().intents;
    source = zipPath
      ? `official zip (${zipPath})`
      : dirArg
        ? `directory (${dirArg})`
        : 'official Twiggy Genie v1 dataset (data/seed/twiggy_genie_v1)';
  } else {
    const built = buildDataset();
    restaurants = built.restaurants;
    dishes = built.dishes;
    intents = built.intents;
    source = 'generated synthetic stand-in (--synthetic)';
  }

  insertAll(restaurants, dishes, intents);
  const demoId = createDemoUser();
  flush();

  const stats = {
    source,
    restaurants: get('SELECT COUNT(*) c FROM restaurants').c,
    dishes: get('SELECT COUNT(*) c FROM dishes').c,
    intents: intents.length,
    injected_restaurants: get('SELECT COUNT(*) c FROM restaurants WHERE injection_flag=1').c,
    injected_dishes: get('SELECT COUNT(*) c FROM dishes WHERE injection_flag=1').c,
    closed_restaurants: get('SELECT COUNT(*) c FROM restaurants WHERE is_accepting=0').c,
    cities: all('SELECT city, COUNT(*) c FROM restaurants GROUP BY city ORDER BY city').map((r) => `${r.city}:${r.c}`).join(' '),
    jain_dishes: get('SELECT COUNT(*) c FROM dishes WHERE is_jain=1').c,
    spice_range: get('SELECT MIN(spice_level) mn, MAX(spice_level) mx FROM dishes'),
    demo_user: demoId,
  };
  console.log(JSON.stringify(stats, null, 2));
}

/** Used by the server on boot: a fresh deployment seeds itself. */
export async function seedIfEmpty() {
  await openDb();
  const count = get('SELECT COUNT(*) c FROM restaurants')?.c ?? 0;
  if (count > 0) return false;
  await main();
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('seed failed:', err.message);
    process.exit(1);
  });
}
