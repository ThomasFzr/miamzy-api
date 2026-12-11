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

-- Bloc 2, étape 1 : un rôle par compte. password_hash = scrypt salé, jamais le mot de passe.
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY,
  first_name     TEXT NOT NULL,
  last_name      TEXT NOT NULL,
  email          TEXT NOT NULL UNIQUE,
  phone          TEXT,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT 'client' CHECK (role IN ('client', 'courier', 'admin')),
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
  status          TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'delivered')),
  courier_id      INTEGER REFERENCES users(id),
  subtotal_cents  INTEGER NOT NULL,
  discount_cents  INTEGER NOT NULL DEFAULT 0,
  total_cents     INTEGER NOT NULL,
  promo_code      TEXT REFERENCES promo_codes(code),
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_courier ON orders(courier_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);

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
-- Bloc 2 : la clé est préfixée par l'id de l'utilisateur ("12:<uuid>"). Sans ce préfixe,
-- quelqu'un qui devine la clé d'un autre client recevrait la réponse de SON paiement.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key            TEXT PRIMARY KEY,
  request_hash   TEXT NOT NULL,
  status_code    INTEGER NOT NULL,
  response_body  TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- Bonus étape 9 : une seule position courante par livreur (PUT = remplacer).
-- Bloc 2, étape 10 : un jeton partenaire = une ligne. revoked_at rempli => jeton refusé.
CREATE TABLE IF NOT EXISTS partner_tokens (
  id             TEXT PRIMARY KEY,
  partner_name   TEXT NOT NULL,
  restaurant_id  INTEGER NOT NULL REFERENCES restaurants(id),
  scope          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  revoked_at     TEXT
);

-- Bloc 2, bonus étape 12 : OAuth 2 (code d'autorisation + PKCE).
-- Applications partenaires enregistrées, avec l'UNIQUE adresse de retour autorisée.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  redirect_uri  TEXT NOT NULL
);
-- Codes d'autorisation : stockés HACHÉS, valables 60 s, utilisables une seule fois.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash       TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL REFERENCES oauth_clients(id),
  user_id         INTEGER NOT NULL REFERENCES users(id),
  redirect_uri    TEXT NOT NULL,
  code_challenge  TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  used_at         TEXT
);
-- Un accord donné par un client à une application. revoked_at rempli => jeton refusé.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id          TEXT PRIMARY KEY,
  client_id   TEXT NOT NULL REFERENCES oauth_clients(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  scope       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS courier_positions (
  courier_id  INTEGER PRIMARY KEY,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  updated_at  TEXT NOT NULL
);
`;

export function openDb(path = process.env.DB_PATH ?? 'miamzy.db', { logSql = false } = {}) {
  const db = new DatabaseSync(path);
  // busy_timeout : si un autre processus tient le verrou, on attend jusqu'à 5 s au lieu d'échouer.
  db.exec('PRAGMA busy_timeout = 5000;');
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
