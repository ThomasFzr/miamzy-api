import { scryptSync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, transaction } from './db.js';

// Générateur pseudo-aléatoire déterministe : même graine => mêmes données (tests reproductibles).
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CITIES = ['Paris', 'Lyon', 'Marseille', 'Lille', 'Nantes', 'Bordeaux', 'Toulouse'];
const KINDS = ['Pizzeria', 'Burger', 'Sushi', 'Thaï', 'Crêperie', 'Tacos', 'Libanais', 'Indien', 'Poké', 'Bistrot'];
const NAMES = ['du Coin', 'Gourmand', 'Express', 'Maison', 'des Amis', 'Royal', 'Futé', 'Bonheur'];
const DISHES = ['Plat du jour', 'Spécialité', 'Menu enfant', 'Salade', 'Dessert maison', 'Boisson', 'Formule midi', 'Accompagnement'];
const FIRST = ['Léa', 'Hugo', 'Chloé', 'Lucas', 'Inès', 'Nathan', 'Camille', 'Yanis', 'Sarah', 'Tom', 'Karim', 'Emma'];
const LAST = ['Martin', 'Bernard', 'Dubois', 'Durand', 'Lefebvre', 'Moreau', 'Garcia', 'Roux', 'Fournier', 'Benali'];

export function hashPassword(password) {
  // N réduit pour que le seed reste rapide ; en production, garder les paramètres par défaut.
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 32, { N: 1024 }).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function seed(db, { restaurants = 25, users = 200, orders = 5000, seed: s = 42 } = {}) {
  const r = rng(s);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const int = (min, max) => min + Math.floor(r() * (max - min + 1));
  const start = Date.parse('2026-01-01T00:00:00Z');
  const span = Date.parse('2026-11-01T00:00:00Z') - start;

  transaction(db, () => {
    const insPromo = db.prepare('INSERT INTO promo_codes (code, percent_off, active) VALUES (?, ?, ?)');
    insPromo.run('BIENVENUE10', 10, 1);
    insPromo.run('MIAM20', 20, 1);
    insPromo.run('NOEL2025', 15, 0); // expiré

    const insResto = db.prepare('INSERT INTO restaurants (id, name, city, created_at) VALUES (?, ?, ?, ?)');
    const insDish = db.prepare('INSERT INTO dishes (id, restaurant_id, name, price_cents) VALUES (?, ?, ?, ?)');
    const dishesByResto = new Map();
    let dishId = 1;
    for (let id = 1; id <= restaurants; id++) {
      const kind = pick(KINDS);
      insResto.run(id, `${kind} ${pick(NAMES)}`, pick(CITIES), new Date(start).toISOString());
      const list = [];
      for (const name of DISHES.slice(0, int(4, DISHES.length))) {
        const price = int(3, 25) * 100 + pick([0, 50, 90]);
        insDish.run(dishId, id, `${name} ${kind.toLowerCase()}`, price);
        list.push({ id: dishId, name: `${name} ${kind.toLowerCase()}`, price });
        dishId++;
      }
      dishesByResto.set(id, list);
    }

    const insUser = db.prepare(
      'INSERT INTO users (id, first_name, last_name, email, phone, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const pwd = hashPassword('motdepasse'); // un seul calcul : le seed reste instantané
    for (let id = 1; id <= users; id++) {
      const first = pick(FIRST);
      const last = pick(LAST);
      insUser.run(
        id, first, last,
        `${first}.${last}.${id}@example.com`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''),
        `+336${String(int(0, 99999999)).padStart(8, '0')}`,
        pwd,
        new Date(start + r() * span).toISOString()
      );
    }

    const insOrder = db.prepare(
      `INSERT INTO orders (id, user_id, restaurant_id, status, subtotal_cents, discount_cents, total_cents, promo_code, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)`
    );
    const insItem = db.prepare(
      'INSERT INTO order_items (order_id, dish_id, name, unit_price_cents, quantity) VALUES (?, ?, ?, ?, ?)'
    );
    const insPayment = db.prepare(
      'INSERT INTO payments (order_id, amount_cents, method, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    // Dates croissantes avec l'id : la liste triée par date récente = tri par id décroissant.
    for (let id = 1; id <= orders; id++) {
      const restaurantId = int(1, restaurants);
      const dishes = dishesByResto.get(restaurantId);
      const lines = [];
      for (let k = int(1, 4); k > 0; k--) lines.push({ dish: pick(dishes), qty: int(1, 3) });
      const subtotal = lines.reduce((sum, l) => sum + l.dish.price * l.qty, 0);
      const createdAt = new Date(start + (span * id) / (orders + 1)).toISOString();
      const paid = r() < 0.8;
      insOrder.run(id, int(1, users), restaurantId, paid ? 'paid' : 'pending', subtotal, subtotal, createdAt);
      for (const l of lines) insItem.run(id, l.dish.id, l.dish.name, l.dish.price, l.qty);
      if (paid) insPayment.run(id, subtotal, 'card', `seed-${id}`, createdAt);
    }
  });
}

// `npm run seed` : recrée la base de dev.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { rmSync } = await import('node:fs');
  const path = process.env.DB_PATH ?? 'miamzy.db';
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  const db = openDb(path);
  seed(db);
  const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  console.log(`Base ${path} : ${count('restaurants')} restaurants, ${count('dishes')} plats, ${count('users')} utilisateurs, ${count('orders')} commandes.`);
}
