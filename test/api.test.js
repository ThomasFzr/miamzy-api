// Étape 8 : le filet de sécurité. Lancer : npm test
// Chaque test vérifie une VALEUR MÉTIER, pas seulement un code HTTP.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seed } from '../src/seed.js';
import { createApp, PAGE_SIZE_MAX } from '../src/app.js';

async function startServer(options) {
  const db = openDb(':memory:');
  seed(db);
  const server = createApp(db, options).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://localhost:${server.address().port}/v1`;
  const call = async (method, path, { body, headers = {}, raw } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
  };
  return { db, server, call };
}

function assertErrorShape(res, status, code) {
  assert.equal(res.status, status);
  assert.deepEqual(Object.keys(res.json), ['error']);
  assert.equal(res.json.error.code, code);
  assert.equal(typeof res.json.error.message, 'string');
  assert.ok(res.json.error.message.length > 10, 'le message doit expliquer quoi faire');
}

describe('Miamzy API', () => {
  let ctx;
  before(async () => { ctx = await startServer({ rateLimitPerMinute: 10_000 }); });
  after(() => ctx.server.close());

  test('paiement rejoué 3 fois avec la même clé = un seul paiement, 3 réponses identiques', async () => {
    const { call, db } = ctx;
    const order = await call('POST', '/restaurants/1/orders', { body: { userId: 1, items: [{ dishId: 1, quantity: 2 }] } });
    assert.equal(order.status, 201);
    const id = order.json.id;
    const pay = () => call('POST', `/orders/${id}/payments`, { body: { method: 'card' }, headers: { 'Idempotency-Key': 'test-key-0001' } });

    const responses = [await pay(), await pay(), await pay()];
    assert.deepEqual(responses.map((r) => r.status), [201, 201, 201]);
    assert.equal(responses[1].text, responses[0].text);
    assert.equal(responses[2].text, responses[0].text);
    assert.equal(responses[0].json.amountCents, order.json.totalCents);

    const rows = db.prepare('SELECT * FROM payments WHERE order_id = ?').all(id);
    assert.equal(rows.length, 1, 'un seul débit en base');
    assert.equal((await call('GET', `/orders/${id}`)).json.status, 'paid');

    // Autre commande + nouvelle clé => nouveau paiement.
    const other = await call('POST', '/restaurants/1/orders', { body: { userId: 2, items: [{ dishId: 1, quantity: 1 }] } });
    const p2 = await call('POST', `/orders/${other.json.id}/payments`, { body: { method: 'card' }, headers: { 'Idempotency-Key': 'test-key-0002' } });
    assert.equal(p2.status, 201);
    assert.notEqual(p2.json.id, responses[0].json.id);

    // Même commande, nouvelle clé => refus, pas de second débit.
    const again = await call('POST', `/orders/${id}/payments`, { body: { method: 'card' }, headers: { 'Idempotency-Key': 'test-key-0003' } });
    assertErrorShape(again, 409, 'ORDER_ALREADY_PAID');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments WHERE order_id = ?').get(id).n, 1);
  });

  test('paiement sans clé refusé avec un message clair', async () => {
    const res = await ctx.call('POST', '/orders/2/payments', { body: { method: 'card' } });
    assertErrorShape(res, 400, 'IDEMPOTENCY_KEY_REQUIRED');
    assert.match(res.json.error.message, /Idempotency-Key/);
  });

  test('la liste ne déborde jamais : défaut paginé, 100 000 plafonné au max', async () => {
    const def = await ctx.call('GET', '/orders');
    assert.equal(def.status, 200);
    assert.equal(def.json.data.length, 20);
    assert.ok(def.json.pagination.totalItems >= 5000);

    const huge = await ctx.call('GET', '/orders?pageSize=100000');
    assert.equal(huge.status, 200);
    assert.equal(huge.json.data.length, PAGE_SIZE_MAX);
    assert.equal(huge.json.pagination.pageSize, PAGE_SIZE_MAX);

    const p2 = await ctx.call('GET', def.json.links.next.replace('/v1', ''));
    const ids1 = new Set(def.json.data.map((o) => o.id));
    assert.ok(p2.json.data.every((o) => !ids1.has(o.id)), 'la page 2 contient d\'autres commandes');
  });

  test('profil sans fuite : ni email, ni téléphone, ni hash, ni dans la commande', async () => {
    const { db, call } = ctx;
    const secret = db.prepare('SELECT email, phone, password_hash FROM users WHERE id = 1').get();
    const profile = await call('GET', '/users/1');
    assert.equal(profile.status, 200);
    assert.deepEqual(Object.keys(profile.json).sort(), ['firstName', 'id', 'lastNameInitial', 'memberSince']);
    for (const value of Object.values(secret)) assert.ok(!profile.text.includes(value));

    const orderId = db.prepare('SELECT id FROM orders WHERE user_id = 1 LIMIT 1').get().id;
    const order = await call('GET', `/orders/${orderId}`);
    for (const value of Object.values(secret)) assert.ok(!order.text.includes(value));
    assert.equal(typeof order.json.userId, 'number', 'la commande référence l\'utilisateur par id, pas par objet');
  });

  test('erreurs honnêtes et de même forme : 404, panier vide, JSON illisible', async () => {
    assertErrorShape(await ctx.call('GET', '/orders/999999'), 404, 'ORDER_NOT_FOUND');
    const empty = await ctx.call('POST', '/restaurants/1/orders', { body: { userId: 1, items: [] } });
    assertErrorShape(empty, 422, 'VALIDATION_FAILED');
    assert.equal(empty.json.error.details[0].field, 'items');
    assertErrorShape(await ctx.call('POST', '/restaurants/1/orders', { raw: '{"userId": 1,,' }), 400, 'INVALID_JSON');
    assertErrorShape(await ctx.call('GET', '/getOrders'), 404, 'ROUTE_NOT_FOUND');
  });

  test('code promo appliqué une seule fois ; sans code, rien ne change', async () => {
    const dish = ctx.db.prepare('SELECT price_cents FROM dishes WHERE id = 1').get();
    const items = [{ dishId: 1, quantity: 2 }];
    const subtotal = dish.price_cents * 2;

    const without = await ctx.call('POST', '/restaurants/1/orders', { body: { userId: 3, items } });
    assert.equal(without.json.totalCents, subtotal);
    assert.equal(without.json.discountCents, 0);

    const withPromo = await ctx.call('POST', '/restaurants/1/orders', { body: { userId: 3, items, promoCode: 'BIENVENUE10' } });
    assert.equal(withPromo.status, 201);
    assert.equal(withPromo.json.discountCents, Math.floor(subtotal * 0.1));
    assert.equal(withPromo.json.totalCents, subtotal - Math.floor(subtotal * 0.1));

    const expired = await ctx.call('POST', '/restaurants/1/orders', { body: { userId: 3, items, promoCode: 'NOEL2025' } });
    assertErrorShape(expired, 422, 'VALIDATION_FAILED');
  });
});

describe('limitation de débit', () => {
  let ctx;
  before(async () => { ctx = await startServer({ rateLimitPerMinute: 5, courierLimitPerMinute: 3 }); });
  after(() => ctx.server.close());

  test('au-delà de la limite : 429 + Retry-After, les autres clients passent', async () => {
    const statuses = [];
    let last;
    for (let i = 0; i < 8; i++) {
      last = await ctx.call('GET', '/orders/1', { headers: { 'X-Api-Key': 'client-A' } });
      statuses.push(last.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429, 429]);
    assertErrorShape(last, 429, 'RATE_LIMITED');
    assert.ok(Number(last.headers.get('retry-after')) > 0);

    const other = await ctx.call('GET', '/orders/1', { headers: { 'X-Api-Key': 'client-B' } });
    assert.equal(other.status, 200);
  });

  test('bonus : un livreur qui s\'emballe est bloqué, pas les autres', async () => {
    const send = (id) => ctx.call('PUT', `/couriers/${id}/position`, { body: { lat: 45.76, lng: 4.83 } });
    const crazy = [];
    for (let i = 0; i < 6; i++) crazy.push((await send(7)).status);
    assert.deepEqual(crazy, [200, 200, 200, 429, 429, 429]);
    assert.equal((await send(8)).status, 200);
  });
});
