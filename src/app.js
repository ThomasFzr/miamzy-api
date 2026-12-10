import express from 'express';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { transaction } from './db.js';
import { ApiError, errorHandler, notFound, validation, sendError } from './errors.js';
import { rateLimit, clientKey } from './rateLimit.js';
import * as out from './serializers.js';

export const PAGE_SIZE_DEFAULT = 20;
export const PAGE_SIZE_MAX = 100;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const PAYMENT_METHODS = ['card', 'paypal'];

// ---------- petites aides de validation ----------
function parseId(raw, what) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ApiError(400, 'INVALID_ID', `L'id de ${what} doit être un entier positif (reçu : "${raw}").`);
  }
  return n;
}

function parseQueryInt(raw, name, fallback, problems) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    problems.push({ field: name, issue: `doit être un entier ≥ 1 (reçu : "${raw}")` });
    return fallback;
  }
  return n;
}

const isPosInt = (v) => Number.isInteger(v) && v > 0;

// Simule le prestataire de paiement (Stripe…). Toujours accepté ici.
function chargeProvider({ amountCents, method }) {
  return { providerRef: `sim_${method}_${amountCents}_${Date.now()}` };
}

export function createApp(db, {
  rateLimitPerMinute = Number(process.env.RATE_LIMIT_PER_MINUTE ?? 120),
  courierLimitPerMinute = Number(process.env.COURIER_LIMIT_PER_MINUTE ?? 20),
  rateWindowMs = 60_000,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('json spaces', 2);

  // Requêtes préparées une fois pour toutes.
  const q = {
    countOrders: db.prepare('SELECT COUNT(*) AS n FROM orders'),
    countOrdersByUser: db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?'),
    // Étape 3 : la base ne lit QUE la page demandée (LIMIT/OFFSET dans le SQL).
    pageOrders: db.prepare(`SELECT id, user_id, restaurant_id, status, total_cents, created_at
                              FROM orders ORDER BY id DESC LIMIT ? OFFSET ?`),
    pageOrdersByUser: db.prepare(`SELECT id, user_id, restaurant_id, status, total_cents, created_at
                              FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`),
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    orderItems: db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id'),
    restaurant: db.prepare('SELECT id FROM restaurants WHERE id = ?'),
    dish: db.prepare('SELECT id, restaurant_id, name, price_cents FROM dishes WHERE id = ?'),
    userExists: db.prepare('SELECT id FROM users WHERE id = ?'),
    // Étape 5 : on ne SELECT même pas email / phone / password_hash.
    userProfile: db.prepare('SELECT id, first_name, last_name, created_at FROM users WHERE id = ?'),
    promo: db.prepare('SELECT code, percent_off, active FROM promo_codes WHERE code = ?'),
    insertOrder: db.prepare(`INSERT INTO orders (user_id, restaurant_id, status, subtotal_cents, discount_cents, total_cents, promo_code, created_at)
                             VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`),
    insertItem: db.prepare('INSERT INTO order_items (order_id, dish_id, name, unit_price_cents, quantity) VALUES (?, ?, ?, ?, ?)'),
    idemGet: db.prepare('SELECT * FROM idempotency_keys WHERE key = ? AND created_at > ?'),
    idemPurge: db.prepare('DELETE FROM idempotency_keys WHERE created_at <= ?'),
    idemInsert: db.prepare('INSERT INTO idempotency_keys (key, request_hash, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?)'),
    paymentByOrder: db.prepare('SELECT id FROM payments WHERE order_id = ?'),
    insertPayment: db.prepare('INSERT INTO payments (order_id, amount_cents, method, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?)'),
    payment: db.prepare('SELECT * FROM payments WHERE id = ?'),
    markPaid: db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?"),
    upsertPosition: db.prepare(`INSERT INTO courier_positions (courier_id, lat, lng, updated_at) VALUES (?, ?, ?, ?)
                                ON CONFLICT(courier_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, updated_at = excluded.updated_at`),
    position: db.prepare('SELECT * FROM courier_positions WHERE courier_id = ?'),
  };

  app.use(express.json({ limit: '100kb' }));

  // ---------- Bonus étape 9 : position des livreurs ----------
  // Déclarée AVANT le limiteur global, avec son propre compteur PAR LIVREUR :
  // un téléphone qui s'emballe ne bloque que lui-même, pas les autres livreurs.
  const courierLimiter = rateLimit({
    name: 'courier', limit: courierLimitPerMinute, windowMs: rateWindowMs,
    keyFn: (req) => `courier:${req.params.courierId}`,
  });
  app.put('/v1/couriers/:courierId/position', courierLimiter, (req, res) => {
    const courierId = parseId(req.params.courierId, 'livreur');
    const { lat, lng } = req.body ?? {};
    const problems = [];
    if (typeof lat !== 'number' || lat < -90 || lat > 90) problems.push({ field: 'lat', issue: 'nombre entre -90 et 90 requis' });
    if (typeof lng !== 'number' || lng < -180 || lng > 180) problems.push({ field: 'lng', issue: 'nombre entre -180 et 180 requis' });
    if (problems.length) throw validation(problems);
    q.upsertPosition.run(courierId, lat, lng, new Date().toISOString());
    res.status(200).json(out.courierPosition(q.position.get(courierId)));
  });

  // ---------- Étape 6 : compteur à l'entrée, AVANT toute route qui touche la base ----------
  app.use(rateLimit({ name: 'global', limit: rateLimitPerMinute, windowMs: rateWindowMs, keyFn: clientKey }));

  app.get('/v1/couriers/:courierId/position', (req, res) => {
    const courierId = parseId(req.params.courierId, 'livreur');
    const row = q.position.get(courierId);
    if (!row) throw new ApiError(404, 'POSITION_NOT_FOUND', `Le livreur ${courierId} n'a encore envoyé aucune position.`);
    res.json(out.courierPosition(row));
  });

  // ---------- Besoin 1 : lister les commandes (étape 3 : paginé) ----------
  app.get('/v1/orders', (req, res) => {
    const problems = [];
    const page = parseQueryInt(req.query.page, 'page', 1, problems);
    const requested = parseQueryInt(req.query.pageSize, 'pageSize', PAGE_SIZE_DEFAULT, problems);
    const userId = req.query.userId === undefined ? undefined : parseQueryInt(req.query.userId, 'userId', undefined, problems);
    if (problems.length) throw validation(problems);

    // Au-delà du max, on PLAFONNE (et on le dit dans la réponse) plutôt que de refuser.
    const pageSize = Math.min(requested, PAGE_SIZE_MAX);
    const offset = (page - 1) * pageSize;
    const rows = userId
      ? q.pageOrdersByUser.all(userId, pageSize, offset)
      : q.pageOrders.all(pageSize, offset);
    const totalItems = (userId ? q.countOrdersByUser.get(userId) : q.countOrders.get()).n;
    const totalPages = Math.ceil(totalItems / pageSize);

    const link = (p) => {
      const params = new URLSearchParams({ page: String(p), pageSize: String(pageSize) });
      if (userId) params.set('userId', String(userId));
      return `/v1/orders?${params}`;
    };
    res.json({
      data: rows.map(out.orderSummary),
      pagination: { page, pageSize, totalItems, totalPages, ...(requested > PAGE_SIZE_MAX ? { pageSizeCappedFrom: requested } : {}) },
      links: { self: link(page), next: page < totalPages ? link(page + 1) : null, prev: page > 1 ? link(page - 1) : null },
    });
  });

  // ---------- Besoin 2 : une commande ----------
  function loadOrder(id) {
    const row = q.order.get(id);
    if (!row) throw notFound('Order', id);
    return out.orderDetail(row, q.orderItems.all(id));
  }

  app.get('/v1/orders/:orderId', (req, res) => {
    res.json(loadOrder(parseId(req.params.orderId, 'commande')));
  });

  // ---------- Besoin 3 : créer une commande dans un restaurant (+ étape 7 : code promo) ----------
  app.post('/v1/restaurants/:restaurantId/orders', (req, res) => {
    const restaurantId = parseId(req.params.restaurantId, 'restaurant');
    if (!q.restaurant.get(restaurantId)) throw notFound('Restaurant', restaurantId);

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiError(400, 'INVALID_BODY', 'Envoyez un objet JSON avec l\'en-tête Content-Type: application/json.');
    }
    const { userId, items, promoCode } = body;
    const problems = [];
    if (!isPosInt(userId)) problems.push({ field: 'userId', issue: 'entier positif requis' });
    else if (!q.userExists.get(userId)) problems.push({ field: 'userId', issue: `aucun utilisateur avec l'id ${userId}` });

    const lines = [];
    if (!Array.isArray(items) || items.length === 0) {
      problems.push({ field: 'items', issue: 'le panier est vide : ajoutez au moins un plat { dishId, quantity }' });
    } else {
      items.forEach((it, i) => {
        if (!isPosInt(it?.dishId)) return problems.push({ field: `items[${i}].dishId`, issue: 'entier positif requis' });
        if (!isPosInt(it?.quantity) || it.quantity > 50) return problems.push({ field: `items[${i}].quantity`, issue: 'entier entre 1 et 50 requis' });
        const dish = q.dish.get(it.dishId);
        if (!dish || dish.restaurant_id !== restaurantId) {
          return problems.push({ field: `items[${i}].dishId`, issue: `le plat ${it.dishId} n'existe pas dans le restaurant ${restaurantId}` });
        }
        lines.push({ dish, quantity: it.quantity });
      });
    }

    let promo = null;
    if (promoCode !== undefined && promoCode !== null) {
      if (typeof promoCode !== 'string') problems.push({ field: 'promoCode', issue: 'chaîne de caractères attendue' });
      else {
        promo = q.promo.get(promoCode.trim().toUpperCase());
        if (!promo || !promo.active) problems.push({ field: 'promoCode', issue: `code promo "${promoCode}" inconnu ou expiré` });
      }
    }
    if (problems.length) throw validation(problems);

    // Prix calculés CÔTÉ SERVEUR à partir de la base, jamais envoyés par le client.
    const subtotal = lines.reduce((s, l) => s + l.dish.price_cents * l.quantity, 0);
    const discount = promo ? Math.floor((subtotal * promo.percent_off) / 100) : 0; // appliquée UNE fois
    const total = subtotal - discount;

    const orderId = transaction(db, () => {
      const { lastInsertRowid } = q.insertOrder.run(userId, restaurantId, subtotal, discount, total, promo?.code ?? null, new Date().toISOString());
      for (const l of lines) q.insertItem.run(lastInsertRowid, l.dish.id, l.dish.name, l.dish.price_cents, l.quantity);
      return Number(lastInsertRowid);
    });

    res.status(201).location(`/v1/orders/${orderId}`).json(loadOrder(orderId));
  });

  // ---------- Besoin 4 : payer une commande (étape 4 : idempotent) ----------
  app.post('/v1/orders/:orderId/payments', (req, res) => {
    const orderId = parseId(req.params.orderId, 'commande');
    const key = req.get('Idempotency-Key');
    if (!key) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED',
        'En-tête Idempotency-Key manquant. Générez un UUID côté client pour ce paiement et renvoyez le même en cas de nouvel essai.');
    }
    if (key.length < 8 || key.length > 128) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key doit faire entre 8 et 128 caractères (un UUID v4 est recommandé).');
    }
    const body = req.body ?? {};
    const requestHash = createHash('sha256').update(JSON.stringify({ orderId, method: body.method })).digest('hex');
    const now = Date.now();

    // SQLite + appels synchrones : tout le bloc est atomique (BEGIN IMMEDIATE).
    const result = transaction(db, () => {
      q.idemPurge.run(new Date(now - IDEMPOTENCY_TTL_MS).toISOString());
      const seen = q.idemGet.get(key, new Date(now - IDEMPOTENCY_TTL_MS).toISOString());
      if (seen) {
        if (seen.request_hash !== requestHash) {
          throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED',
            'Cette Idempotency-Key a déjà servi pour une autre requête. Utilisez une nouvelle clé pour un nouveau paiement.');
        }
        return { status: seen.status_code, body: JSON.parse(seen.response_body), replayed: true };
      }

      if (!PAYMENT_METHODS.includes(body.method)) {
        throw validation([{ field: 'method', issue: `valeur attendue : ${PAYMENT_METHODS.join(' ou ')}` }]);
      }
      const order = q.order.get(orderId);
      if (!order) throw notFound('Order', orderId);
      if (order.status === 'paid' || q.paymentByOrder.get(orderId)) {
        throw new ApiError(409, 'ORDER_ALREADY_PAID', `La commande ${orderId} est déjà payée. Aucun nouveau débit n'a été fait.`);
      }

      chargeProvider({ amountCents: order.total_cents, method: body.method });
      const createdAt = new Date(now).toISOString();
      const { lastInsertRowid } = q.insertPayment.run(orderId, order.total_cents, body.method, key, createdAt);
      q.markPaid.run(orderId);
      const responseBody = out.payment(q.payment.get(lastInsertRowid));
      q.idemInsert.run(key, requestHash, 201, JSON.stringify(responseBody), createdAt);
      return { status: 201, body: responseBody, replayed: false };
    });

    res.set('Idempotent-Replayed', String(result.replayed));
    res.status(result.status).json(result.body);
  });

  // ---------- Besoin 5 : profil d'un utilisateur (étape 5 : sans fuite) ----------
  app.get('/v1/users/:userId', (req, res) => {
    const userId = parseId(req.params.userId, 'utilisateur');
    const row = q.userProfile.get(userId);
    if (!row) throw notFound('User', userId);
    res.json(out.publicUser(row));
  });

  // Contrat servi par l'API elle-même.
  app.get('/openapi.yaml', (req, res) => res.sendFile(fileURLToPath(new URL('../openapi.yaml', import.meta.url))));

  app.use((req, res) => sendError(res, 404, 'ROUTE_NOT_FOUND', `Aucune route ${req.method} ${req.path}. Voir /openapi.yaml.`));
  app.use(errorHandler);
  return app;
}
