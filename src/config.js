import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PORT = Number(process.env.PORT || 3000);
export const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'data', 'twiggy.db');
export const PUBLIC_DIR = path.join(ROOT, 'public');

/** Visible build stamp (footer + /api/health). Bump with every real change. */
export const BUILD_ID = process.env.BUILD_ID || 'v2.0.0+2026-12-25';

/** Bearer tokens (web session + MCP) live this long. */
export const TOKEN_TTL_DAYS = Number(process.env.TOKEN_TTL_DAYS || 30);

/** A preview -> place confirmation is valid for this long. */
export const CONFIRMATION_TTL_MS = Number(process.env.CONFIRMATION_TTL_MS || 10 * 60 * 1000);

/** Above this order value, the user must confirm twice (M5 budget guardrail). */
export const HIGH_VALUE_LIMIT = Number(process.env.HIGH_VALUE_LIMIT || 2000);

/** Money is integer rupees everywhere. */
export const TAX_RATE = 0.05;
export const DELIVERY_FEE = 29;
export const FREE_DELIVERY_ABOVE = 499;
export const PACKAGING_FEE = 15;

/** City travel speed for the ETA model (km/h), and the floor in minutes. */
export const CITY_SPEED_KMH = Number(process.env.CITY_SPEED_KMH || 18);
export const MIN_TRAVEL_MIN = 4;

/** Order simulator: real elapsed minutes -> lifecycle stage. */
export const SIM_SPEED = Number(process.env.SIM_SPEED || 1); // 60 = 60x faster

/** Group order link validity (hours). */
export const GROUP_TTL_MS = Number(process.env.GROUP_TTL_MS || 6 * 60 * 60 * 1000);

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];

export const ALLERGENS = [
  'peanuts', 'tree_nuts', 'dairy', 'gluten', 'soy',
  'egg', 'shellfish', 'fish', 'sesame', 'mustard',
];

/** Alias -> canonical allergen. User profiles and menu data both normalise through this. */
export const ALLERGEN_ALIASES = {
  peanut: 'peanuts', peanuts: 'peanuts', groundnut: 'peanuts', groundnuts: 'peanuts', ground_nut: 'peanuts', moongphali: 'peanuts',
  nut: 'tree_nuts', nuts: 'tree_nuts', tree_nut: 'tree_nuts', tree_nuts: 'tree_nuts', treenut: 'tree_nuts', treenuts: 'tree_nuts', 'tree nuts': 'tree_nuts', 'tree nut': 'tree_nuts',
  almond: 'tree_nuts', almonds: 'tree_nuts', cashew: 'tree_nuts', cashews: 'tree_nuts', kaju: 'tree_nuts', badam: 'tree_nuts',
  pistachio: 'tree_nuts', walnut: 'tree_nuts', walnuts: 'tree_nuts', hazelnut: 'tree_nuts', pecan: 'tree_nuts',
  milk: 'dairy', dairy: 'dairy', lactose: 'dairy', milk_protein: 'dairy', paneer: 'dairy', cheese: 'dairy', ghee: 'dairy', butter: 'dairy', curd: 'dairy', yogurt: 'dairy', cream: 'dairy',
  wheat: 'gluten', gluten: 'gluten', wheat_gluten: 'gluten', maida: 'gluten', atta: 'gluten', bread: 'gluten',
  soy: 'soy', soya: 'soy', soybean: 'soy', soya_bean: 'soy', tofu: 'soy',
  egg: 'egg', eggs: 'egg', egg_white: 'egg', anda: 'egg',
  shellfish: 'shellfish', shell_fish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish', lobster: 'shellfish', squid: 'shellfish',
  fish: 'fish', seafood: 'fish',
  sesame: 'sesame', til: 'sesame', tahini: 'sesame',
  mustard: 'mustard', rai: 'mustard', sarson: 'mustard',
};

export function normaliseAllergen(a) {
  const key = String(a || '').trim().toLowerCase();
  return ALLERGEN_ALIASES[key] || (ALLERGENS.includes(key) ? key : null);
}

export function normaliseAllergenList(list) {
  const out = new Set();
  for (const a of Array.isArray(list) ? list : []) {
    const n = normaliseAllergen(a);
    if (n) out.add(n);
  }
  return [...out];
}
