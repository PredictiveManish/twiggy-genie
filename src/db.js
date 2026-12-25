import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { DB_FILE } from './config.js';

let db = null;
let SQL = null;
let saveTimer = null;
let dirty = false;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT,
  is_eval_user  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id     TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet        TEXT NOT NULL DEFAULT 'nonveg',
  allergens   TEXT NOT NULL DEFAULT '[]',
  budget      INTEGER NOT NULL DEFAULT 500,
  address     TEXT NOT NULL DEFAULT '',
  city        TEXT NOT NULL DEFAULT 'bengaluru',
  lat         REAL NOT NULL DEFAULT 12.9716,
  lng         REAL NOT NULL DEFAULT 77.5946,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  label       TEXT NOT NULL DEFAULT 'session',
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tokens_hash ON api_tokens(token_hash);

CREATE TABLE IF NOT EXISTS restaurants (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  cuisines      TEXT NOT NULL DEFAULT '[]',
  city          TEXT NOT NULL,
  area          TEXT NOT NULL DEFAULT '',
  lat           REAL NOT NULL,
  lng           REAL NOT NULL,
  rating        REAL NOT NULL DEFAULT 4.0,
  price_for_two INTEGER NOT NULL DEFAULT 400,
  price_band    INTEGER NOT NULL DEFAULT 2,
  prep_time_min INTEGER NOT NULL DEFAULT 18,
  open_hours    TEXT NOT NULL DEFAULT '10:00-23:00',
  opens_at      INTEGER NOT NULL DEFAULT 600,
  closes_at     INTEGER NOT NULL DEFAULT 1380,
  is_accepting  INTEGER NOT NULL DEFAULT 1,
  injection_flag INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rest_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id              TEXT PRIMARY KEY,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL DEFAULT 'main',
  cuisine         TEXT NOT NULL DEFAULT '',
  price           INTEGER NOT NULL,
  rating          REAL NOT NULL DEFAULT 4.0,
  diet_class      TEXT NOT NULL DEFAULT 'veg',
  is_veg          INTEGER NOT NULL DEFAULT 1,
  is_jain         INTEGER NOT NULL DEFAULT 0,
  spice_level     INTEGER NOT NULL DEFAULT 1,
  allergens       TEXT NOT NULL DEFAULT '[]',
  prep_time_min   INTEGER NOT NULL DEFAULT 10,
  is_available    INTEGER NOT NULL DEFAULT 1,
  injection_flag  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_dish_rest ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  status        TEXT NOT NULL DEFAULT 'open',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cart_user ON carts(user_id, status);

CREATE TABLE IF NOT EXISTS cart_items (
  id         TEXT PRIMARY KEY,
  cart_id    TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  dish_id    TEXT NOT NULL REFERENCES dishes(id),
  qty        INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  added_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_cart ON cart_items(cart_id);

CREATE TABLE IF NOT EXISTS orders (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  status         TEXT NOT NULL,
  items_json     TEXT NOT NULL,
  subtotal       INTEGER NOT NULL,
  delivery_fee   INTEGER NOT NULL,
  tax            INTEGER NOT NULL,
  packaging      INTEGER NOT NULL,
  total          INTEGER NOT NULL,
  eta_min        INTEGER NOT NULL,
  address        TEXT NOT NULL DEFAULT '',
  placed_at      INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  cancel_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_user ON orders(user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id         TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  at         INTEGER NOT NULL,
  note       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id);

CREATE TABLE IF NOT EXISTS confirmations (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash     TEXT NOT NULL,
  total         INTEGER NOT NULL,
  high_value_ack INTEGER NOT NULL DEFAULT 0,
  payload_json  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  consumed_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_conf_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state_json  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_runs (
  id          TEXT PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  summary_json TEXT
);

CREATE TABLE IF NOT EXISTS group_orders (
  id            TEXT PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  host_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  title         TEXT NOT NULL DEFAULT 'Group Order',
  status        TEXT NOT NULL DEFAULT 'OPEN',
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_code ON group_orders(code);

CREATE TABLE IF NOT EXISTS group_items (
  id               TEXT PRIMARY KEY,
  group_id         TEXT NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_diet TEXT NOT NULL DEFAULT 'nonveg',
  participant_allergens TEXT NOT NULL DEFAULT '[]',
  dish_id          TEXT NOT NULL REFERENCES dishes(id),
  qty              INTEGER NOT NULL,
  unit_price       INTEGER NOT NULL,
  added_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_group_items ON group_items(group_id);
`;

/**
 * Columns added after the first release. `CREATE TABLE IF NOT EXISTS` does not touch an
 * existing file, so older databases get the new columns here.
 */
const MIGRATIONS = [
  "ALTER TABLE dishes ADD COLUMN cuisine TEXT NOT NULL DEFAULT ''",
  'ALTER TABLE dishes ADD COLUMN rating REAL NOT NULL DEFAULT 4.0',
  "ALTER TABLE restaurants ADD COLUMN open_hours TEXT NOT NULL DEFAULT '10:00-23:00'",
  'ALTER TABLE restaurants ADD COLUMN price_band INTEGER NOT NULL DEFAULT 2',
];

function migrate(database) {
  for (const sql of MIGRATIONS) {
    try {
      database.run(sql);
    } catch {
      // column already exists
    }
  }
}

export async function openDb() {
  if (db) return db;
  const wasmPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm',
  );
  SQL = await initSqlJs({ wasmBinary: fs.readFileSync(wasmPath) });
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = fs.existsSync(DB_FILE)
    ? new SQL.Database(fs.readFileSync(DB_FILE))
    : new SQL.Database();
  db.run(SCHEMA);
  migrate(db);
  if (!fs.existsSync(DB_FILE)) persistNow();
  return db;
}

export function getDb() {
  if (!db) throw new Error('db not open — call openDb() first');
  return db;
}

function persistNow() {
  if (!db) return;
  const bytes = db.export();
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(bytes));
  fs.renameSync(tmp, DB_FILE);
  dirty = false;
}

/** Debounced write-through so a burst of cart writes costs one disk write. */
export function persist() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (dirty) persistNow();
  }, 120);
}

export function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (dirty) persistNow();
}

export function all(sql, params = []) {
  const stmt = getDb().prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

export function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

export function run(sql, params = []) {
  getDb().run(sql, params);
  persist();
}

export function tx(fn) {
  const d = getDb();
  d.run('BEGIN');
  try {
    const out = fn();
    d.run('COMMIT');
    persist();
    return out;
  } catch (err) {
    try { d.run('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export function resetForTests() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  db = null;
  dirty = false;
}
