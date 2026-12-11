import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { transaction } from './db.js';
import { ApiError, errorHandler, notFound, validation, sendError } from './errors.js';
import { rateLimit, clientKey } from './rateLimit.js';
import { authenticate, allow, issueUserToken, issuePartnerToken, loginGuard } from './auth.js';
import { hashPassword, verifyPassword, dummyHash } from './passwords.js';
import * as out from './serializers.js';
import { mountOAuthPublic, mountOAuthPrivate } from './oauth.js';

export const PAGE_SIZE_DEFAULT = 20;
export const PAGE_SIZE_MAX = 100;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const PAYMENT_METHODS = ['card', 'paypal'];
export const ORDER_STATUSES = ['pending', 'paid', 'delivered'];
const SEARCH_LIMIT = 20;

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
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.trim().length <= max;
const normalizeEmail = (e) => String(e ?? '').trim().toLowerCase();
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;

function requireObjectBody(req) {
  if (!isObject(req.body)) {
    throw new ApiError(400, 'INVALID_BODY', 'Envoyez un objet JSON avec l\'en-tête Content-Type: application/json.');
  }
  return req.body;
}

// Simule le prestataire de paiement (Stripe…). Toujours accepté ici.
function chargeProvider({ amountCents, method }) {
  return { providerRef: `sim_${method}_${amountCents}_${Date.now()}` };
}

export function createApp(db, config, {
  rateLimitPerMinute = Number(process.env.RATE_LIMIT_PER_MINUTE ?? 120),
  courierLimitPerMinute = Number(process.env.COURIER_LIMIT_PER_MINUTE ?? 20),
  rateWindowMs = 60_000,
  authLog = console.warn,
} = {}) {
  if (!config?.jwtSecret) throw new Error('createApp : configuration manquante (voir src/config.js).');
  const app = express();
  app.disable('x-powered-by');
  app.set('json spaces', 2);
  app.set('trust proxy', false);

  // Requêtes préparées une fois pour toutes. Bloc 2, étape 8 : TOUTES les valeurs reçues
  // passent par des paramètres `?`. Aucune requête n'est construite en collant du texte reçu.
  const ORDER_COLS = 'id, user_id, restaurant_id, status, courier_id, total_cents, created_at';
  const q = {
    countOrders: db.prepare('SELECT COUNT(*) AS n FROM orders'),
    countOrdersByUser: db.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ?'),
    countOrdersByCourier: db.prepare('SELECT COUNT(*) AS n FROM orders WHERE courier_id = ?'),
    countOrdersByRestaurant: db.prepare('SELECT COUNT(*) AS n FROM orders WHERE restaurant_id = ?'),
    // Étape 3 (TP 1) : la base ne lit QUE la page demandée (LIMIT/OFFSET dans le SQL).
    pageOrders: db.prepare(`SELECT ${ORDER_COLS} FROM orders ORDER BY id DESC LIMIT ? OFFSET ?`),
    // Bloc 2, étape 4 : l'identité du client vient du JETON (req.auth.userId), jamais de l'URL.
    pageOrdersByUser: db.prepare(`SELECT ${ORDER_COLS} FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`),
    pageOrdersByCourier: db.prepare(`SELECT ${ORDER_COLS} FROM orders WHERE courier_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`),
    pageOrdersByRestaurant: db.prepare(`SELECT ${ORDER_COLS} FROM orders WHERE restaurant_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`),
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    orderItems: db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id'),
    restaurant: db.prepare('SELECT id FROM restaurants WHERE id = ?'),
    // Étape 8 : le texte cherché est une DONNÉE (paramètre), pas un morceau de SQL.
    searchRestaurants: db.prepare(`SELECT id, name, city FROM restaurants
                                   WHERE name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`),
    dish: db.prepare('SELECT id, restaurant_id, name, price_cents FROM dishes WHERE id = ?'),
    // Étape 5 (TP 1) : on ne SELECT même pas email / phone / password_hash.
    userProfile: db.prepare('SELECT id, first_name, last_name, created_at FROM users WHERE id = ?'),
    userPrivate: db.prepare('SELECT id, email, first_name, last_name, phone, role, created_at FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT id, role, password_hash FROM users WHERE email = ?'),
    insertUser: db.prepare(`INSERT INTO users (first_name, last_name, email, phone, password_hash, role, created_at)
                            VALUES (?, ?, ?, ?, ?, 'client', ?)`),
    updateUser: db.prepare(`UPDATE users SET first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name),
                            phone = COALESCE(?, phone) WHERE id = ?`),
    promo: db.prepare('SELECT code, percent_off, active FROM promo_codes WHERE code = ?'),
    insertOrder: db.prepare(`INSERT INTO orders (user_id, restaurant_id, status, subtotal_cents, discount_cents, total_cents, promo_code, created_at)
                             VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`),
    insertItem: db.prepare('INSERT INTO order_items (order_id, dish_id, name, unit_price_cents, quantity) VALUES (?, ?, ?, ?, ?)'),
    setStatus: db.prepare('UPDATE orders SET status = ? WHERE id = ?'),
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
    insertPartnerToken: db.prepare(`INSERT INTO partner_tokens (id, partner_name, restaurant_id, scope, created_at, expires_at)
                                    VALUES (?, ?, ?, ?, ?, ?)`),
    partnerToken: db.prepare('SELECT * FROM partner_tokens WHERE id = ?'),
    // Un jeton partenaire est actif si sa ligne existe et n'est pas révoquée : jeton émis par
    // l'admin (étape 10) ou accord donné par un client (bonus étape 12).
    activePartnerToken: db.prepare(`SELECT id FROM partner_tokens WHERE id = ? AND revoked_at IS NULL
                                    UNION ALL SELECT id FROM oauth_grants WHERE id = ? AND revoked_at IS NULL`),
    revokePartnerToken: db.prepare('UPDATE partner_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
  };

  // Haché factice calculé dès le démarrage : le 1er essai sur un e-mail inconnu n'est pas plus lent.
  dummyHash();
  const requireAuth = authenticate({ config, isPartnerTokenActive: (id) => Boolean(id && q.activePartnerToken.get(id, id)) });
  const guard = loginGuard({
    maxFailures: config.loginMaxFailures, lockSeconds: config.loginLockSeconds,
    ipMaxFailures: config.loginIpMaxFailures, log: authLog,
  });

  // Bloc 2, étape 5 : TOUTE route protégée se déclare avec la liste des rôles autorisés.
  // Oublier la liste fait planter le démarrage : une route sans règle ne peut pas exister.
  const route = (method, path, roles, ...handlers) => {
    if (!Array.isArray(roles) || roles.length === 0) throw new Error(`Route ${method.toUpperCase()} ${path} déclarée sans rôle autorisé.`);
    app[method](path, requireAuth, allow(...roles), ...handlers);
  };

  app.use(express.json({ limit: '100kb' }));

  // ---------- Bonus TP 1 : position des livreurs ----------
  // Bloc 2 : le livreur est authentifié, et ne met à jour QUE sa propre position.
  // Le compteur est indexé par l'id du JETON : un attaquant ne peut pas épuiser
  // le compteur d'un autre livreur en appelant son URL.
  const courierLimiter = rateLimit({
    name: 'courier', limit: courierLimitPerMinute, windowMs: rateWindowMs,
    keyFn: (req) => `courier:${req.auth.userId}`,
  });
  route('put', '/v1/couriers/:courierId/position', ['courier'], courierLimiter, (req, res) => {
    const courierId = parseId(req.params.courierId, 'livreur');
    if (courierId !== req.auth.userId) {
      throw new ApiError(403, 'FORBIDDEN', 'Un livreur ne peut mettre à jour que sa propre position.');
    }
    const { lat, lng } = req.body ?? {};
    const problems = [];
    if (typeof lat !== 'number' || lat < -90 || lat > 90) problems.push({ field: 'lat', issue: 'nombre entre -90 et 90 requis' });
    if (typeof lng !== 'number' || lng < -180 || lng > 180) problems.push({ field: 'lng', issue: 'nombre entre -180 et 180 requis' });
    if (problems.length) throw validation(problems);
    q.upsertPosition.run(courierId, lat, lng, new Date().toISOString());
    res.status(200).json(out.courierPosition(q.position.get(courierId)));
  });

  // ---------- Étape 6 (TP 1) : compteur à l'entrée, AVANT toute route qui touche la base ----------
  app.use(rateLimit({ name: 'global', limit: rateLimitPerMinute, windowMs: rateWindowMs, keyFn: clientKey }));

  // =====================================================================================
  // ROUTES PUBLIQUES — la liste est courte et explicite. Tout ce qui suit est protégé.
  // =====================================================================================

  // ---------- Bloc 2, étape 1 : inscription ----------
  app.post('/v1/auth/register', async (req, res) => {
    const body = requireObjectBody(req);
    // Liste blanche : on ne lit QUE ces champs. "role", "id", "password_hash"… sont ignorés.
    const { email, password, firstName, lastName, phone } = body;
    const problems = [];
    const mail = normalizeEmail(email);
    if (!EMAIL_RE.test(mail)) problems.push({ field: 'email', issue: 'adresse e-mail valide requise' });
    if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
      problems.push({ field: 'password', issue: 'entre 12 et 128 caractères' });
    }
    if (!isText(firstName, 1, 50)) problems.push({ field: 'firstName', issue: 'texte de 1 à 50 caractères requis' });
    if (!isText(lastName, 1, 50)) problems.push({ field: 'lastName', issue: 'texte de 1 à 50 caractères requis' });
    if (phone !== undefined && phone !== null && !/^\+?[0-9 .-]{6,20}$/.test(String(phone))) {
      problems.push({ field: 'phone', issue: 'numéro de téléphone invalide' });
    }
    if (problems.length) throw validation(problems);

    const passwordHash = await hashPassword(password);
    let id;
    try {
      // Le rôle est écrit EN DUR dans la requête SQL : 'client', quoi qu'on envoie.
      ({ lastInsertRowid: id } = q.insertUser.run(firstName.trim(), lastName.trim(), mail, phone ?? null, passwordHash, new Date().toISOString()));
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        throw new ApiError(409, 'EMAIL_ALREADY_USED', 'Un compte existe déjà avec cet e-mail. Connectez-vous ou utilisez « mot de passe oublié ».');
      }
      throw err;
    }
    res.status(201).location(`/v1/users/${id}`).json(out.privateUser(q.userPrivate.get(id)));
  });

  // ---------- Bloc 2, étapes 2 et 6 : connexion ----------
  app.post('/v1/auth/login', async (req, res) => {
    const body = requireObjectBody(req);
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password) {
      throw validation([{ field: !email ? 'email' : 'password', issue: 'requis' }]);
    }

    // Compte bloqué : on refuse AVANT de vérifier le mot de passe (même s'il est bon).
    const retryAfter = guard.check(email, req.ip);
    if (retryAfter) {
      throw new ApiError(429, 'TOO_MANY_LOGIN_ATTEMPTS',
        `Trop d'essais de connexion. Réessayez dans ${retryAfter} s.`, { headers: { 'Retry-After': String(retryAfter) } });
    }

    const user = q.userByEmail.get(email);
    // Compte inconnu : on calcule QUAND MÊME un scrypt, pour un temps de réponse identique.
    const ok = await verifyPassword(password, user?.password_hash ?? await dummyHash());
    if (!user || !ok) {
      guard.failure(email, req.ip);
      // MÊME code, MÊME message, que le compte existe ou non : rien à apprendre en comparant.
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'E-mail ou mot de passe incorrect.');
    }
    guard.success(email);
    res.json({
      accessToken: issueUserToken(config, user),
      tokenType: 'Bearer',
      expiresIn: config.tokenTtlSeconds,
    });
  });

  // ---------- Bloc 2, étape 8 : recherche de restaurants (publique : le catalogue) ----------
  app.get('/v1/restaurants', (req, res) => {
    const raw = req.query.q ?? '';
    if (typeof raw !== 'string' || raw.length > 50) {
      throw validation([{ field: 'q', issue: 'texte de 50 caractères maximum' }]);
    }
    // On échappe aussi les jokers de LIKE (% et _) : "%" cherche un vrai signe pour cent.
    const pattern = `%${raw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    res.json({ data: q.searchRestaurants.all(pattern, SEARCH_LIMIT).map(out.restaurant) });
  });

  // ---------- Bonus étape 12 : écran d'autorisation et échange du code (publics) ----------
  mountOAuthPublic(app, { db, config, guard });

  // Contrat servi par l'API elle-même.
  app.get('/openapi.yaml', (req, res) => res.sendFile(fileURLToPath(new URL('../openapi.yaml', import.meta.url))));

  // =====================================================================================
  // À PARTIR D'ICI : REFUS PAR DÉFAUT. Pas de jeton valide => 401, sur TOUTES les routes,
  // y compris celles qu'on ajoutera demain et les adresses inconnues.
  // =====================================================================================
  app.use(requireAuth);
  // Tout ce qui est sous /v1/admin est réservé à l'admin, même une route oubliée.
  app.use('/v1/admin', allow('admin'));
  mountOAuthPrivate(route, { db });

  // ---------- Pagination commune ----------
  function paginate(req, res, { count, page: pageStmt, args, basePath, serialize, extraParams = {} }) {
    const problems = [];
    const page = parseQueryInt(req.query.page, 'page', 1, problems);
    const requested = parseQueryInt(req.query.pageSize, 'pageSize', PAGE_SIZE_DEFAULT, problems);
    if (problems.length) throw validation(problems);

    // Au-delà du max, on PLAFONNE (et on le dit dans la réponse) plutôt que de refuser.
    const pageSize = Math.min(requested, PAGE_SIZE_MAX);
    const offset = (page - 1) * pageSize;
    const rows = pageStmt.all(...args, pageSize, offset);
    const totalItems = count.get(...args).n;
    const totalPages = Math.ceil(totalItems / pageSize);
    const link = (p) => `${basePath}?${new URLSearchParams({ page: String(p), pageSize: String(pageSize), ...extraParams })}`;
    res.json({
      data: rows.map(serialize),
      pagination: { page, pageSize, totalItems, totalPages, ...(requested > PAGE_SIZE_MAX ? { pageSizeCappedFrom: requested } : {}) },
      links: { self: link(page), next: page < totalPages ? link(page + 1) : null, prev: page > 1 ? link(page - 1) : null },
    });
  }

  // ---------- Besoin 1 : lister les commandes ----------
  // Bloc 2, étape 4 : le client ne voit QUE les siennes, le livreur celles qu'il livre,
  // l'admin toutes. Le filtre vient du jeton ; le paramètre userId n'est lu que pour l'admin.
  route('get', '/v1/orders', ['client', 'courier', 'admin', 'partner'], (req, res) => {
    const { role, userId } = req.auth;
    const common = { basePath: '/v1/orders', serialize: out.orderSummary };
    // Bonus étape 12 : une appli autorisée par un client lit les commandes de CE client, et rien d'autre.
    if (role === 'partner') {
      if (!req.auth.ownerId || !req.auth.scope.includes('orders:read')) {
        throw new ApiError(403, 'FORBIDDEN', 'Votre compte n\'a pas le droit d\'effectuer cette action.');
      }
      return paginate(req, res, { ...common, count: q.countOrdersByUser, page: q.pageOrdersByUser, args: [req.auth.ownerId] });
    }
    if (role === 'client') return paginate(req, res, { ...common, count: q.countOrdersByUser, page: q.pageOrdersByUser, args: [userId] });
    if (role === 'courier') return paginate(req, res, { ...common, count: q.countOrdersByCourier, page: q.pageOrdersByCourier, args: [userId] });
    const problems = [];
    const filter = req.query.userId === undefined ? undefined : parseQueryInt(req.query.userId, 'userId', undefined, problems);
    if (problems.length) throw validation(problems);
    if (filter) return paginate(req, res, { ...common, count: q.countOrdersByUser, page: q.pageOrdersByUser, args: [filter], extraParams: { userId: String(filter) } });
    return paginate(req, res, { ...common, count: q.countOrders, page: q.pageOrders, args: [] });
  });

  // ---------- Bloc 2, étape 5 : route admin, toutes les commandes de tous les clients ----------
  route('get', '/v1/admin/orders', ['admin'], (req, res) => {
    paginate(req, res, { count: q.countOrders, page: q.pageOrders, args: [], basePath: '/v1/admin/orders', serialize: out.orderSummary });
  });

  // ---------- Besoin 2 : une commande ----------
  // Bloc 2, étape 4 : la commande d'un autre renvoie 404, exactement comme une commande
  // inexistante. Avec 403, l'attaquant apprendrait quels ids existent (et combien).
  function canSeeOrder(order, auth) {
    if (auth.role === 'admin') return true;
    if (auth.role === 'client') return order.user_id === auth.userId; // [garde:propriétaire]
    if (auth.role === 'courier') return order.courier_id === auth.userId;
    return false;
  }

  function findVisibleOrder(id, auth) {
    const row = q.order.get(id);
    if (!row || !canSeeOrder(row, auth)) throw notFound('Order', id);
    return row;
  }

  const orderDetail = (id) => out.orderDetail(q.order.get(id), q.orderItems.all(id));

  route('get', '/v1/orders/:orderId', ['client', 'courier', 'admin'], (req, res) => {
    const id = parseId(req.params.orderId, 'commande');
    findVisibleOrder(id, req.auth);
    res.json(orderDetail(id));
  });

  // ---------- Bloc 2, étapes 5 et 7 : changer le statut (livreur ou admin) ----------
  route('patch', '/v1/orders/:orderId', ['courier', 'admin'], (req, res) => {
    const id = parseId(req.params.orderId, 'commande');
    const body = requireObjectBody(req);
    // Seul "status" est modifiable ici. Prix, client, livreur : jamais depuis le client.
    if (!ORDER_STATUSES.includes(body.status)) {
      throw validation([{ field: 'status', issue: `valeur attendue : ${ORDER_STATUSES.join(', ')}` }]);
    }
    const order = findVisibleOrder(id, req.auth);
    // Un livreur ne fait qu'une chose : passer une commande payée à « livrée ».
    if (req.auth.role === 'courier' && !(order.status === 'paid' && body.status === 'delivered')) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION',
        `Un livreur ne peut passer une commande que de « paid » à « delivered » (statut actuel : ${order.status}).`);
    }
    q.setStatus.run(body.status, id);
    res.json(orderDetail(id));
  });

  // ---------- Besoin 3 : créer une commande dans un restaurant ----------
  route('post', '/v1/restaurants/:restaurantId/orders', ['client'], (req, res) => {
    const restaurantId = parseId(req.params.restaurantId, 'restaurant');
    if (!q.restaurant.get(restaurantId)) throw notFound('Restaurant', restaurantId);
    const body = requireObjectBody(req);
    // Liste blanche des champs : items et promoCode. Le client est celui du JETON :
    // un "userId" envoyé dans le corps est ignoré, tout comme un prix ou un statut.
    const { items, promoCode } = body;
    const userId = req.auth.userId;
    const problems = [];

    const lines = [];
    if (!Array.isArray(items) || items.length === 0) {
      problems.push({ field: 'items', issue: 'le panier est vide : ajoutez au moins un plat { dishId, quantity }' });
    } else if (items.length > 50) {
      problems.push({ field: 'items', issue: '50 lignes maximum' });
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
      if (typeof promoCode !== 'string' || promoCode.length > 30) problems.push({ field: 'promoCode', issue: 'chaîne de 30 caractères maximum attendue' });
      else {
        promo = q.promo.get(promoCode.trim().toUpperCase());
        if (!promo || !promo.active) problems.push({ field: 'promoCode', issue: `code promo "${promoCode}" inconnu ou expiré` });
      }
    }
    if (problems.length) throw validation(problems);

    // Prix calculés CÔTÉ SERVEUR à partir de la base, jamais lus dans la requête.
    const subtotal = lines.reduce((s, l) => s + l.dish.price_cents * l.quantity, 0);
    const discount = promo ? Math.floor((subtotal * promo.percent_off) / 100) : 0; // appliquée UNE fois
    const total = subtotal - discount;

    const orderId = transaction(db, () => {
      const { lastInsertRowid } = q.insertOrder.run(userId, restaurantId, subtotal, discount, total, promo?.code ?? null, new Date().toISOString());
      for (const l of lines) q.insertItem.run(lastInsertRowid, l.dish.id, l.dish.name, l.dish.price_cents, l.quantity);
      return Number(lastInsertRowid);
    });

    res.status(201).location(`/v1/orders/${orderId}`).json(orderDetail(orderId));
  });

  // ---------- Besoin 4 : payer une commande (TP 1 étape 4 : idempotent) ----------
  route('post', '/v1/orders/:orderId/payments', ['client'], (req, res) => {
    const orderId = parseId(req.params.orderId, 'commande');
    const key = req.get('Idempotency-Key');
    if (!key) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED',
        'En-tête Idempotency-Key manquant. Générez un UUID côté client pour ce paiement et renvoyez le même en cas de nouvel essai.');
    }
    if (key.length < 8 || key.length > 128) {
      throw new ApiError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key doit faire entre 8 et 128 caractères (un UUID v4 est recommandé).');
    }
    const userId = req.auth.userId;
    // Bloc 2 : on vérifie la propriété AVANT de rejouer une réponse mémorisée.
    findVisibleOrder(orderId, req.auth);
    const scopedKey = `${userId}:${key}`;
    const body = req.body ?? {};
    const requestHash = createHash('sha256').update(JSON.stringify({ orderId, method: body.method })).digest('hex');
    const now = Date.now();

    // SQLite + appels synchrones : tout le bloc est atomique (BEGIN IMMEDIATE).
    const result = transaction(db, () => {
      q.idemPurge.run(new Date(now - IDEMPOTENCY_TTL_MS).toISOString());
      const seen = q.idemGet.get(scopedKey, new Date(now - IDEMPOTENCY_TTL_MS).toISOString());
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
      if (order.status !== 'pending' || q.paymentByOrder.get(orderId)) {
        throw new ApiError(409, 'ORDER_ALREADY_PAID', `La commande ${orderId} est déjà payée. Aucun nouveau débit n'a été fait.`);
      }

      // Le montant vient de la BASE, jamais de la requête.
      chargeProvider({ amountCents: order.total_cents, method: body.method });
      const createdAt = new Date(now).toISOString();
      const { lastInsertRowid } = q.insertPayment.run(orderId, order.total_cents, body.method, scopedKey, createdAt);
      q.markPaid.run(orderId);
      const responseBody = out.payment(q.payment.get(lastInsertRowid));
      q.idemInsert.run(scopedKey, requestHash, 201, JSON.stringify(responseBody), createdAt);
      return { status: 201, body: responseBody, replayed: false };
    });

    res.set('Idempotent-Replayed', String(result.replayed));
    res.status(result.status).json(result.body);
  });

  // ---------- Besoin 5 : profil ----------
  // Soi-même ou admin ; sinon 404, comme un compte inexistant.
  const canSeeUser = (id, auth) => auth.role === 'admin' || id === auth.userId; // [garde:profil]

  route('get', '/v1/me', ['client', 'courier', 'admin'], (req, res) => {
    res.json(out.privateUser(q.userPrivate.get(req.auth.userId)));
  });

  route('get', '/v1/users/:userId', ['client', 'courier', 'admin'], (req, res) => {
    const userId = parseId(req.params.userId, 'utilisateur');
    const row = canSeeUser(userId, req.auth) ? q.userProfile.get(userId) : undefined;
    if (!row) throw notFound('User', userId);
    res.json(out.publicUser(row));
  });

  // ---------- Bloc 2, étape 7 : modifier son profil ----------
  route('patch', '/v1/users/:userId', ['client', 'courier', 'admin'], (req, res) => {
    const userId = parseId(req.params.userId, 'utilisateur');
    if (!canSeeUser(userId, req.auth) || !q.userProfile.get(userId)) throw notFound('User', userId);
    const body = requireObjectBody(req);
    // Liste blanche : seuls ces trois champs sont modifiables. "role", "email",
    // "password_hash", "id"… sont ignorés : on ne recopie JAMAIS req.body en base.
    const { firstName, lastName, phone } = body;
    const problems = [];
    if (firstName !== undefined && !isText(firstName, 1, 50)) problems.push({ field: 'firstName', issue: 'texte de 1 à 50 caractères' });
    if (lastName !== undefined && !isText(lastName, 1, 50)) problems.push({ field: 'lastName', issue: 'texte de 1 à 50 caractères' });
    if (phone !== undefined && !/^\+?[0-9 .-]{6,20}$/.test(String(phone))) problems.push({ field: 'phone', issue: 'numéro de téléphone invalide' });
    if (problems.length) throw validation(problems);
    q.updateUser.run(firstName?.trim() ?? null, lastName?.trim() ?? null, phone ?? null, userId);
    res.json(out.privateUser(q.userPrivate.get(userId)));
  });

  // ---------- Bonus TP 1 : lire la position d'un livreur ----------
  route('get', '/v1/couriers/:courierId/position', ['client', 'courier', 'admin'], (req, res) => {
    const courierId = parseId(req.params.courierId, 'livreur');
    const row = q.position.get(courierId);
    if (!row) throw new ApiError(404, 'POSITION_NOT_FOUND', `Le livreur ${courierId} n'a encore envoyé aucune position.`);
    res.json(out.courierPosition(row));
  });

  // ---------- Bloc 2, étape 10 : partenaire en lecture seule ----------
  route('post', '/v1/admin/partner-tokens', ['admin'], (req, res) => {
    const body = requireObjectBody(req);
    const { partnerName, restaurantId } = body;
    const problems = [];
    if (!isText(partnerName, 2, 80)) problems.push({ field: 'partnerName', issue: 'texte de 2 à 80 caractères requis' });
    if (!isPosInt(restaurantId)) problems.push({ field: 'restaurantId', issue: 'entier positif requis' });
    else if (!q.restaurant.get(restaurantId)) problems.push({ field: 'restaurantId', issue: `aucun restaurant avec l'id ${restaurantId}` });
    if (problems.length) throw validation(problems);

    const id = randomUUID();
    const now = Date.now();
    q.insertPartnerToken.run(id, partnerName.trim(), restaurantId, 'orders:read', new Date(now).toISOString(),
      new Date(now + config.partnerTokenTtlSeconds * 1000).toISOString());
    res.status(201).location(`/v1/admin/partner-tokens/${id}`).json({
      ...out.partnerToken(q.partnerToken.get(id)),
      accessToken: issuePartnerToken(config, { id, restaurantId }), // montré UNE seule fois
      tokenType: 'Bearer',
    });
  });

  // Révoquer UN partenaire, sans toucher aux autres ni changer la clé de signature.
  route('delete', '/v1/admin/partner-tokens/:tokenId', ['admin'], (req, res) => {
    const row = q.partnerToken.get(String(req.params.tokenId));
    if (!row) throw new ApiError(404, 'PARTNER_TOKEN_NOT_FOUND', 'Aucun jeton partenaire avec cet id.');
    q.revokePartnerToken.run(new Date().toISOString(), row.id);
    res.status(204).end();
  });

  // Commandes d'un restaurant : l'admin, ou un partenaire dont le jeton couvre CE restaurant.
  route('get', '/v1/restaurants/:restaurantId/orders', ['partner', 'admin'], (req, res) => {
    const restaurantId = parseId(req.params.restaurantId, 'restaurant');
    if (req.auth.role === 'partner') {
      if (!req.auth.scope.includes('orders:read') || req.auth.restaurantId !== restaurantId) {
        throw new ApiError(403, 'OUT_OF_SCOPE', 'Ce jeton ne donne accès qu\'aux commandes d\'un autre restaurant.');
      }
    }
    if (!q.restaurant.get(restaurantId)) throw notFound('Restaurant', restaurantId);
    paginate(req, res, {
      count: q.countOrdersByRestaurant, page: q.pageOrdersByRestaurant, args: [restaurantId],
      basePath: `/v1/restaurants/${restaurantId}/orders`,
      serialize: req.auth.role === 'partner' ? out.orderForPartner : out.orderSummary,
    });
  });

  app.use((req, res) => sendError(res, 404, 'ROUTE_NOT_FOUND', `Aucune route ${req.method} ${req.path}. Voir /openapi.yaml.`));
  app.use(errorHandler);
  return app;
}
