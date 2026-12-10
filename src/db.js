import { DatabaseSync } from 'node:sqlite';

// Prix : entiers en centimes d'euro (jamais de flottants pour de l'argent).
// Dates : texte ISO 8601 en UTC, ex. "2026-11-20T10:15:00.000Z".
const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dishes (
  id             INTEGER PRIMARY KEY,
  restaurant_id  INTEGER NOT NULL REFERENCES restaurants(id),
  name           TEXT NOT NULL,
  price_cents    INTEGER NOT NULL CHECK (price_cents >= 0)
);

CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY,
  first_name     TEXT NOT NULL,
  last_name      TEXT NOT NULL,
  email          TEXT NOT NULL UNIQUE,
  phone          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS promo_codes (
  code         TEXT PRIMARY KEY,
  percent_off  INTEGER NOT NULL CHECK (percent_off BETWEEN 1 AND 100),
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  restaurant_id   INTEGER NOT NULL REFERENCES restaurants(id),
  status          TEXT NOT NULL CHECK (status IN ('pending', 'paid')),
  subtotal_cents  INTEGER NOT NULL,
  discount_cents  INTEGER NOT NULL DEFAULT 0,
  total_cents     INTEGER NOT NULL,
  promo_code      TEXT REFERENCES promo_codes(code),
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);

CREATE TABLE IF NOT EXISTS order_items (
  id                INTEGER PRIMARY KEY,
  order_id          INTEGER NOT NULL REFERENCES orders(id),
  dish_id           INTEGER NOT NULL REFERENCES dishes(id),
  name              TEXT NOT NULL,
  unit_price_cents  INTEGER NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

-- Une commande ne peut être payée qu'une fois (UNIQUE order_id),
-- et une clé d'idempotence ne crée qu'un paiement (UNIQUE idempotency_key).
CREATE TABLE IF NOT EXISTS payments (
  id               INTEGER PRIMARY KEY,
  order_id         INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  amount_cents     INTEGER NOT NULL,
  method           TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_at       TEXT NOT NULL
);

-- Réponse mémorisée pour chaque clé : un renvoi rejoue exactement la même réponse.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key            TEXT PRIMARY KEY,
  request_hash   TEXT NOT NULL,
  status_code    INTEGER NOT NULL,
  response_body  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- Bonus étape 9 : une seule position courante par livreur (PUT = remplacer).
CREATE TABLE IF NOT EXISTS courier_positions (
  courier_id  INTEGER PRIMARY KEY,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

export function openDb(path = process.env.DB_PATH ?? 'miamzy.db', { logSql = false } = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  if (logSql) {
    // Étape 3 : permet de voir la requête réellement envoyée à la base.
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = prepare(sql);
      for (const m of ['all', 'get', 'run']) {
        const fn = stmt[m].bind(stmt);
        stmt[m] = (...args) => {
          console.log(`[SQL] ${sql.replace(/\s+/g, ' ').trim()} -- params: ${JSON.stringify(args)}`);
          return fn(...args);
        };
      }
      return stmt;
    };
  }
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
