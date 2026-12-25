import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { run, get } from './db.js';
import { CITIES } from './data/generate.js';
import {
  DIETS, TOKEN_TTL_DAYS, normaliseAllergenList,
} from './config.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const CITY_ALIASES = {
  bangalore: 'bengaluru', bengaluru: 'bengaluru', blr: 'bengaluru',
  bombay: 'mumbai', mumbai: 'mumbai', bom: 'mumbai',
  delhi: 'delhi', 'new delhi': 'delhi', 'delhi ncr': 'delhi', ncr: 'delhi', gurgaon: 'delhi', gurugram: 'delhi', noida: 'delhi',
  hyderabad: 'hyderabad', hyd: 'hyderabad',
  pune: 'pune', pnq: 'pune',
  chennai: 'chennai', madras: 'chennai', maa: 'chennai',
};

export function normaliseCity(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (CITY_ALIASES[k]) return CITY_ALIASES[k];
  const found = CITIES.find((c) => k.includes(c.key));
  return found ? found.key : 'bengaluru';
}

export function cityMeta(key) {
  const norm = normaliseCity(key);
  return CITIES.find((c) => c.key === norm) || CITIES[0];
}

export function normaliseProfile(input = {}) {
  const dietRaw = String(input.diet || 'nonveg').toLowerCase().trim().replace(/[-_\s]/g, '');
  let diet = 'nonveg';
  if (dietRaw === 'veg' || dietRaw === 'vegetarian' || dietRaw === 'pureveg') diet = 'veg';
  else if (dietRaw === 'jain' || dietRaw === 'sattvik') diet = 'jain';
  else if (dietRaw === 'eggetarian' || dietRaw === 'egg' || dietRaw === 'eggitarian') diet = 'eggetarian';
  else if (DIETS.includes(dietRaw)) diet = dietRaw;

  const meta = cityMeta(input.city);
  const budget = Number.isFinite(Number(input.budget)) && Number(input.budget) > 0
    ? Math.round(Number(input.budget)) : 500;
  return {
    diet,
    allergens: normaliseAllergenList(input.allergens),
    budget,
    address: String(input.address || '').trim() || `${meta.areas[0]}, ${meta.name}`,
    city: meta.key,
    lat: Number.isFinite(Number(input.lat)) ? Number(input.lat) : meta.lat,
    lng: Number.isFinite(Number(input.lng)) ? Number(input.lng) : meta.lng,
  };
}

export function createUser({ email, password, name, profile, isEvalUser = false }) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const p = normaliseProfile(profile || {});
  run('INSERT INTO users (id,email,name,password_hash,is_eval_user,created_at) VALUES (?,?,?,?,?,?)',
    [id, String(email).toLowerCase().trim(), name || 'Twiggy user',
      password ? bcrypt.hashSync(password, 10) : null, isEvalUser ? 1 : 0, now]);
  run(`INSERT INTO profiles (user_id,diet,allergens,budget,address,city,lat,lng,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
  [id, p.diet, JSON.stringify(p.allergens), p.budget, p.address, p.city, p.lat, p.lng, now]);
  return getUser(id);
}

export function getUser(id) {
  const u = get('SELECT * FROM users WHERE id = ?', [id]);
  if (!u) return null;
  const p = get('SELECT * FROM profiles WHERE user_id = ?', [id]);
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    is_eval_user: Boolean(u.is_eval_user),
    profile: p ? {
      diet: p.diet,
      allergens: JSON.parse(p.allergens || '[]'),
      budget: p.budget,
      address: p.address,
      city: p.city,
      lat: p.lat,
      lng: p.lng,
    } : null,
  };
}

export function updateProfile(userId, patch) {
  const current = getUser(userId).profile;
  const next = normaliseProfile({ ...current, ...patch });
  run(`UPDATE profiles SET diet=?, allergens=?, budget=?, address=?, city=?, lat=?, lng=?, updated_at=?
       WHERE user_id=?`,
  [next.diet, JSON.stringify(next.allergens), next.budget, next.address, next.city,
    next.lat, next.lng, Date.now(), userId]);
  return getUser(userId);
}

export function issueToken(userId, label = 'session') {
  const raw = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  run(`INSERT INTO api_tokens (id,user_id,token_hash,label,created_at,expires_at,revoked)
       VALUES (?,?,?,?,?,?,0)`,
  [crypto.randomUUID(), userId, sha256(raw), label, now,
    now + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000]);
  return raw;
}

export function revokeToken(raw) {
  run('UPDATE api_tokens SET revoked = 1 WHERE token_hash = ?', [sha256(raw)]);
}

/** Resolve a raw bearer token to { user } or null. Tokens are stored hashed only. */
export function authenticate(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const row = get('SELECT * FROM api_tokens WHERE token_hash = ?', [sha256(rawToken)]);
  if (!row || row.revoked) return null;
  if (row.expires_at < Date.now()) return null;
  const user = getUser(row.user_id);
  return user ? { user, tokenId: row.id } : null;
}

export function login(email, password) {
  const u = get('SELECT * FROM users WHERE email = ?', [String(email || '').toLowerCase().trim()]);
  if (!u || !u.password_hash) return null;
  if (!bcrypt.compareSync(String(password || ''), u.password_hash)) return null;
  return getUser(u.id);
}

/**
 * The contract endpoint used by the automated tests: create a fresh user with this profile
 * and hand back a bearer token that works on /mcp.
 */
export function createEvalUser(profileSpec = {}) {
  const p = normaliseProfile(profileSpec);
  const email = `eval+${crypto.randomUUID().slice(0, 12)}@twiggy.test`;
  const user = createUser({
    email,
    name: 'Eval user',
    profile: p,
    isEvalUser: true,
  });
  const token = issueToken(user.id, 'eval');
  return { user, token };
}

export function bearerFrom(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

export function requireAuth(req, res, next) {
  const auth = authenticate(bearerFrom(req));
  if (!auth) {
    res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid bearer token. See README: POST /api/eval/token.' });
    return;
  }
  req.user = auth.user;
  next();
}
