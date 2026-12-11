// Bloc 2, étape 11 : chaque attaque du cours devient un test qui tourne tout seul.
// Un test de sécurité vérifie un REFUS : le bon code d'erreur, ET rien de modifié en base.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { createHash, randomBytes } from 'node:crypto';
import { startServer, assertErrorShape, DEMO_PASSWORD, ACCOUNTS } from './helpers.js';
import { loadConfig, ConfigError } from '../src/config.js';

// Modifie la partie « contenu » d'un JWT en gardant l'en-tête et la signature d'origine.
function tamper(token, changes) {
  const [header, payload, signature] = token.split('.');
  const data = { ...JSON.parse(Buffer.from(payload, 'base64url')), ...changes };
  return [header, Buffer.from(JSON.stringify(data)).toString('base64url'), signature].join('.');
}

describe('Attaques rejouées contre l\'API', () => {
  let ctx;
  before(async () => { ctx = await startServer({ rateLimitPerMinute: 10_000 }); });
  after(() => ctx.server.close());

  test('étape 1 — inscription : le rôle envoyé est ignoré, le mot de passe n\'est lisible nulle part', async () => {
    const { call, db } = ctx;
    const password = 'un-mot-de-passe-solide';
    const res = await call('POST', '/auth/register', {
      body: { email: 'pirate@mail.fr', password, firstName: 'Eve', lastName: 'Pirate', role: 'admin', id: 1 },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.role, 'client');
    assert.notEqual(res.json.id, 1);
    assert.ok(!res.text.includes(password), 'le mot de passe ne revient pas dans la réponse');
    assert.ok(!res.text.includes('scrypt$'), 'le haché ne revient pas dans la réponse');

    const row = db.prepare('SELECT role, password_hash FROM users WHERE email = ?').get('pirate@mail.fr');
    assert.equal(row.role, 'client');
    assert.ok(row.password_hash.startsWith('scrypt$'));
    assert.ok(!row.password_hash.includes(password));
    const plain = db.prepare('SELECT COUNT(*) AS n FROM users WHERE password_hash NOT LIKE ?').get('scrypt$%');
    assert.equal(plain.n, 0, 'aucun mot de passe en clair en base');
  });

  test('étape 2 — connexion : même réponse pour un compte inconnu et un mauvais mot de passe ; jeton de 15 min max', async () => {
    const { call } = ctx;
    const wrongPassword = await call('POST', '/auth/login', { body: { email: ACCOUNTS.client2, password: 'mauvais-mot-de-passe' } });
    const unknownAccount = await call('POST', '/auth/login', { body: { email: 'personne@mail.fr', password: 'mauvais-mot-de-passe' } });
    assertErrorShape(wrongPassword, 401, 'INVALID_CREDENTIALS');
    assert.equal(unknownAccount.status, wrongPassword.status);
    assert.equal(unknownAccount.text, wrongPassword.text, 'rien à apprendre en comparant les deux réponses');

    const ok = await call('POST', '/auth/login', { body: { email: ACCOUNTS.client2, password: DEMO_PASSWORD } });
    assert.equal(ok.status, 200);
    const claims = jwt.decode(ok.json.accessToken);
    assert.ok(claims.exp - claims.iat <= 15 * 60, 'durée de vie ≤ 15 minutes');
    assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'iat', 'iss', 'jti', 'role', 'sub']);
    assert.ok(!ok.text.includes(DEMO_PASSWORD));
  });

  test('étape 2 — sans jeton ou avec un jeton expiré : 401 sur toutes les routes du TP 1', async () => {
    const { call, config } = ctx;
    const expired = jwt.sign({ role: 'admin' }, config.jwtSecret, {
      algorithm: 'HS256', subject: '5', issuer: 'miamzy-api', audience: 'miamzy', expiresIn: -10,
    });
    const routes = [
      ['GET', '/orders'], ['GET', '/orders/1'], ['POST', '/restaurants/1/orders'],
      ['POST', '/orders/1/payments'], ['GET', '/users/1'],
    ];
    for (const [method, path] of routes) {
      const body = method === 'POST' ? { items: [{ dishId: 1, quantity: 1 }], method: 'card' } : undefined;
      assertErrorShape(await call(method, path, { body }), 401, 'AUTH_REQUIRED');
      assertErrorShape(await call(method, path, { body, token: expired }), 401, 'TOKEN_EXPIRED');
    }
    assert.equal((await call('GET', '/orders')).headers.get('www-authenticate')?.startsWith('Bearer'), true);
  });

  test('étape 3 — jeton modifié à la main, sans signature, ou signé avec une autre clé : 401', async () => {
    const { call, tokens, config } = ctx;
    const promoted = tamper(tokens.client1, { role: 'admin' });
    const [header, payload] = tokens.client1.split('.');
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const unsigned = `${unsignedHeader}.${Buffer.from(JSON.stringify({ ...jwt.decode(tokens.client1), role: 'admin' })).toString('base64url')}.`;
    const otherKey = jwt.sign({ role: 'admin' }, 'une-autre-cle-de-signature-de-32-caracteres!', {
      algorithm: 'HS256', subject: '5', issuer: 'miamzy-api', audience: 'miamzy', expiresIn: 600,
    });
    const noSignature = `${header}.${payload}.`;
    for (const token of [promoted, unsigned, otherKey, noSignature]) {
      assertErrorShape(await call('GET', '/admin/orders', { token }), 401, 'INVALID_TOKEN');
    }
    // Contrôle : le vrai jeton admin, signé avec la vraie clé, passe.
    assert.equal(jwt.verify(tokens.admin, config.jwtSecret).role, 'admin');
    assert.equal((await call('GET', '/admin/orders', { token: tokens.admin })).status, 200);
  });

  test('étape 4 — un client ne lit, ne paie, ne voit que ce qui est à lui (IDOR)', async () => {
    const { call, db, tokens } = ctx;
    const mine = await call('POST', '/restaurants/1/orders', { token: tokens.client1, body: { items: [{ dishId: 1, quantity: 1 }] } });
    const id = mine.json.id;

    const list = await call('GET', '/orders?pageSize=100', { token: tokens.client2 });
    assert.ok(list.json.data.length > 0);
    assert.ok(list.json.data.every((o) => o.userId === 2), 'la liste ne contient que les commandes du client connecté');
    // Même en demandant explicitement les commandes de quelqu'un d'autre.
    const trick = await call('GET', '/orders?userId=1&pageSize=100', { token: tokens.client2 });
    assert.ok(trick.json.data.every((o) => o.userId === 2));

    assertErrorShape(await call('GET', `/orders/${id}`, { token: tokens.client2 }), 404, 'ORDER_NOT_FOUND');
    assertErrorShape(await call('GET', '/users/1', { token: tokens.client2 }), 404, 'USER_NOT_FOUND');
    const pay = await call('POST', `/orders/${id}/payments`, {
      token: tokens.client2, body: { method: 'card' }, headers: { 'Idempotency-Key': 'idor-attempt-0001' },
    });
    assertErrorShape(pay, 404, 'ORDER_NOT_FOUND');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments WHERE order_id = ?').get(id).n, 0, 'aucun paiement créé');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'pending');
  });

  test('étape 5 — routes réservées : client 403, sans jeton 401 ; seul le livreur marque « livrée »', async () => {
    const { call, db, tokens } = ctx;
    assert.equal((await call('GET', '/admin/orders', { token: tokens.admin })).json.pagination.totalItems >= 5000, true);
    assertErrorShape(await call('GET', '/admin/orders', { token: tokens.client1 }), 403, 'FORBIDDEN');
    assertErrorShape(await call('GET', '/admin/orders', { token: tokens.courier1 }), 403, 'FORBIDDEN');
    assertErrorShape(await call('GET', '/admin/orders'), 401, 'AUTH_REQUIRED');

    const order = db.prepare("SELECT id, user_id FROM orders WHERE status = 'paid' AND courier_id = 3 AND user_id = 1 LIMIT 1").get();
    const byClient = await call('PATCH', `/orders/${order.id}`, { token: tokens.client1, body: { status: 'delivered' } });
    assertErrorShape(byClient, 403, 'FORBIDDEN');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status, 'paid', 'statut inchangé');

    const byOtherCourier = await call('PATCH', `/orders/${order.id}`, { token: tokens.courier2, body: { status: 'delivered' } });
    assertErrorShape(byOtherCourier, 404, 'ORDER_NOT_FOUND');

    const byCourier = await call('PATCH', `/orders/${order.id}`, { token: tokens.courier1, body: { status: 'delivered' } });
    assert.equal(byCourier.status, 200);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status, 'delivered');
  });

  test('étape 7 — champs et valeurs vérifiés : rôle, quantité négative, prix envoyé, statut inconnu', async () => {
    const { call, db, tokens } = ctx;
    const promote = await call('PATCH', '/users/2', { token: tokens.client2, body: { role: 'admin', firstName: 'Hugo' } });
    assert.equal(promote.status, 200);
    assert.equal(promote.json.role, 'client');
    assert.equal(db.prepare('SELECT role FROM users WHERE id = 2').get().role, 'client');

    const before = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
    const negative = await call('POST', '/restaurants/1/orders', { token: tokens.client2, body: { items: [{ dishId: 1, quantity: -3 }] } });
    assertErrorShape(negative, 422, 'VALIDATION_FAILED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, before, 'aucune commande créée');

    const price = db.prepare('SELECT price_cents FROM dishes WHERE id = 1').get().price_cents;
    const cheat = await call('POST', '/restaurants/1/orders', {
      token: tokens.client2,
      body: { items: [{ dishId: 1, quantity: 2, unitPriceCents: 1 }], totalCents: 0, status: 'paid', userId: 1 },
    });
    assert.equal(cheat.status, 201);
    assert.equal(cheat.json.totalCents, price * 2, 'le prix envoyé est ignoré');
    assert.equal(cheat.json.status, 'pending');
    assert.equal(cheat.json.userId, 2, 'le client vient du jeton, pas du corps');

    const order = db.prepare("SELECT id FROM orders WHERE status = 'paid' AND courier_id = 3 LIMIT 1").get();
    const bad = await call('PATCH', `/orders/${order.id}`, { token: tokens.courier1, body: { status: 'teleportee' } });
    assertErrorShape(bad, 422, 'VALIDATION_FAILED');
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status, 'paid');
  });

  test('étape 8 — recherche : pas d\'injection SQL, pas de joker', async () => {
    const { call } = ctx;
    const piz = await call('GET', '/restaurants?q=piz');
    assert.equal(piz.status, 200);
    assert.ok(piz.json.data.length > 0);
    assert.ok(piz.json.data.every((r) => /piz/i.test(r.name)), '?q=piz ne renvoie que des pizzerias');

    for (const q of ["' OR '1'='1", "%' OR '1'='1", "x'; DROP TABLE restaurants; --", '%', '_']) {
      const res = await call('GET', `/restaurants?q=${encodeURIComponent(q)}`);
      assert.equal(res.status, 200);
      assert.equal(res.json.data.length, 0, `q=${q} doit renvoyer 0 résultat`);
    }
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n, 25, 'la table est intacte');
  });

  test('étape 10 — jeton partenaire : lecture d\'un seul restaurant, rien d\'autre, révocable', async () => {
    const { call, db, tokens } = ctx;
    const issued = await call('POST', '/admin/partner-tokens', { token: tokens.admin, body: { partnerName: 'StatResto', restaurantId: 3 } });
    assert.equal(issued.status, 201);
    const partner = issued.json.accessToken;
    assertErrorShape(await call('POST', '/admin/partner-tokens', { token: tokens.client1, body: { partnerName: 'X', restaurantId: 3 } }), 403, 'FORBIDDEN');

    const read = await call('GET', '/restaurants/3/orders', { token: partner });
    assert.equal(read.status, 200);
    assert.ok(read.json.data.length > 0);
    assert.ok(read.json.data.every((o) => o.restaurantId === 3 && !('userId' in o)), 'ce restaurant seulement, sans données client');

    const before = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
    assertErrorShape(await call('POST', '/restaurants/3/orders', { token: partner, body: { items: [{ dishId: 1, quantity: 1 }] } }), 403, 'FORBIDDEN');
    const pending = db.prepare("SELECT id FROM orders WHERE restaurant_id = 3 AND status = 'pending' LIMIT 1").get();
    assertErrorShape(await call('POST', `/orders/${pending.id}/payments`, { token: partner, body: { method: 'card' }, headers: { 'Idempotency-Key': 'partner-0001' } }), 403, 'FORBIDDEN');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, before);
    assert.equal(db.prepare('SELECT status FROM orders WHERE id = ?').get(pending.id).status, 'pending');

    assertErrorShape(await call('GET', '/restaurants/4/orders', { token: partner }), 403, 'OUT_OF_SCOPE');
    assertErrorShape(await call('GET', '/orders', { token: partner }), 403, 'FORBIDDEN');
    assertErrorShape(await call('GET', '/admin/orders', { token: partner }), 403, 'FORBIDDEN');

    // Un autre partenaire n'est pas touché par la révocation du premier.
    const other = (await call('POST', '/admin/partner-tokens', { token: tokens.admin, body: { partnerName: 'Autre', restaurantId: 3 } })).json.accessToken;
    assert.equal((await call('DELETE', `/admin/partner-tokens/${issued.json.id}`, { token: tokens.admin })).status, 204);
    assertErrorShape(await call('GET', '/restaurants/3/orders', { token: partner }), 401, 'TOKEN_REVOKED');
    assert.equal((await call('GET', '/restaurants/3/orders', { token: other })).status, 200);
  });
});

describe('Force brute sur la connexion (étape 6)', () => {
  let ctx;
  before(async () => { ctx = await startServer({ rateLimitPerMinute: 10_000 }); });
  after(() => ctx.server.close());

  test('après 5 échecs : 429 + Retry-After, même avec le bon mot de passe ; journal sans mot de passe', async () => {
    const { call, logs } = ctx;
    const email = ACCOUNTS.client1;
    const tried = ['azerty', 'motdepasse', 'soleil123', '123456789', 'password1'];
    for (const password of tried) {
      assertErrorShape(await call('POST', '/auth/login', { body: { email, password } }), 401, 'INVALID_CREDENTIALS');
    }
    const blocked = await call('POST', '/auth/login', { body: { email, password: DEMO_PASSWORD } });
    assertErrorShape(blocked, 429, 'TOO_MANY_LOGIN_ATTEMPTS');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.ok(!('accessToken' in blocked.json));

    // Un autre compte n'est pas bloqué.
    assert.equal((await call('POST', '/auth/login', { body: { email: ACCOUNTS.client2, password: DEMO_PASSWORD } })).status, 200);

    assert.ok(logs.length >= 5, 'chaque échec est journalisé');
    for (const line of logs) {
      for (const password of [...tried, DEMO_PASSWORD]) assert.ok(!line.includes(password), `mot de passe dans le journal : ${line}`);
      assert.ok(!line.includes(email), 'e-mail masqué dans le journal');
    }
  });
});

describe('Secrets (étape 9)', () => {
  test('l\'API refuse de démarrer sans clé, ou avec une clé de moins de 32 caractères', () => {
    assert.throws(() => loadConfig({}), ConfigError);
    assert.throws(() => loadConfig({ JWT_SECRET: 'secret' }), ConfigError);
    assert.throws(() => loadConfig({ JWT_SECRET: 'x'.repeat(31) }), ConfigError);
    assert.equal(loadConfig({ JWT_SECRET: 'x'.repeat(32) }).jwtSecret.length, 32);
  });
});

describe('Bonus étape 12 : écran d\'autorisation (OAuth 2 + PKCE)', () => {
  let ctx;
  before(async () => { ctx = await startServer({ rateLimitPerMinute: 10_000 }); });
  after(() => ctx.server.close());

  const REDIRECT = 'http://localhost:4000/callback';
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = { client_id: 'nutriapp', redirect_uri: REDIRECT, response_type: 'code', state: 'etat-aleatoire-123', code_challenge: challenge, code_challenge_method: 'S256' };
  const origin = () => `http://localhost:${ctx.server.address().port}`;
  const submit = (fields) => fetch(`${origin()}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, ...fields }),
  });
  const exchange = (code, extra = {}) => ctx.call('POST', '/oauth/token', {
    body: { grant_type: 'authorization_code', code, client_id: 'nutriapp', redirect_uri: REDIRECT, code_verifier: verifier, ...extra },
  });

  test('page « souhaite lire vos commandes », Refuser, Autoriser, jeton limité, révocation', async () => {
    const { call, db, tokens } = ctx;
    // La page s'affiche, protégée contre l'affichage dans un cadre (clickjacking).
    const pageRes = await fetch(`${origin()}/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('x-frame-options'), 'DENY');
    const html = await pageRes.text();
    assert.match(html, /NutriApp souhaite lire vos commandes/);
    assert.match(html, /Refuser/);
    assert.match(html, /Autoriser/);

    // Adresse de retour non enregistrée : on NE redirige PAS (pas de tremplin vers un site pirate).
    const evil = await fetch(`${origin()}/oauth/authorize?${new URLSearchParams({ ...params, redirect_uri: 'https://pirate.example/vol' })}`, { redirect: 'manual' });
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.get('location'), null);

    // Refuser : retour chez le partenaire avec error=access_denied, aucun code.
    const denied = await submit({ decision: 'deny' });
    assert.equal(denied.status, 303);
    const deniedUrl = new URL(denied.headers.get('location'));
    assert.equal(deniedUrl.searchParams.get('error'), 'access_denied');
    assert.equal(deniedUrl.searchParams.get('state'), params.state);
    assert.equal(deniedUrl.searchParams.get('code'), null);

    // Autoriser avec un mauvais mot de passe : pas de code.
    const wrong = await submit({ decision: 'allow', email: 'client1@miamzy.test', password: 'mauvais-mot-de-passe' });
    assert.equal(wrong.status, 401);

    // Autoriser : un code à usage unique.
    const allowed = await submit({ decision: 'allow', email: 'client1@miamzy.test', password: DEMO_PASSWORD });
    assert.equal(allowed.status, 303);
    const url = new URL(allowed.headers.get('location'));
    assert.equal(`${url.origin}${url.pathname}`, REDIRECT);
    assert.equal(url.searchParams.get('state'), params.state);
    const code = url.searchParams.get('code');
    assert.ok(code);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM oauth_codes WHERE code_hash = ?').get(code).n, 0, 'le code est stocké haché');

    // PKCE : sans le bon code_verifier, le code volé ne sert à rien.
    assertErrorShape(await exchange(code, { code_verifier: randomBytes(32).toString('base64url') }), 400, 'INVALID_GRANT');
    const ok = await exchange(code);
    assert.equal(ok.status, 200);
    const token = ok.json.accessToken;
    assertErrorShape(await exchange(code), 400, 'INVALID_GRANT'); // usage unique

    // Le jeton : lire les commandes de client1, et rien d'autre.
    const list = await call('GET', '/orders?pageSize=100', { token });
    assert.equal(list.status, 200);
    assert.ok(list.json.data.length > 0);
    assert.ok(list.json.data.every((o) => o.userId === 1), 'seulement les commandes du client qui a autorisé');
    assertErrorShape(await call('POST', '/restaurants/1/orders', { token, body: { items: [{ dishId: 1, quantity: 1 }] } }), 403, 'FORBIDDEN');
    assertErrorShape(await call('GET', '/me', { token }), 403, 'FORBIDDEN');
    assertErrorShape(await call('GET', '/restaurants/1/orders', { token }), 403, 'OUT_OF_SCOPE');

    // Le client voit l'accord et le retire ; un autre client ne peut pas le retirer.
    const grants = await call('GET', '/me/authorizations', { token: tokens.client1 });
    assert.equal(grants.json.data.length, 1);
    assert.equal(grants.json.data[0].clientName, 'NutriApp');
    const grantId = grants.json.data[0].id;
    assertErrorShape(await call('DELETE', `/me/authorizations/${grantId}`, { token: tokens.client2 }), 404, 'AUTHORIZATION_NOT_FOUND');
    assert.equal((await call('GET', '/orders', { token })).status, 200, 'toujours actif après la tentative de client2');
    assert.equal((await call('DELETE', `/me/authorizations/${grantId}`, { token: tokens.client1 })).status, 204);
    assertErrorShape(await call('GET', '/orders', { token }), 401, 'TOKEN_REVOKED');
    assert.equal((await call('GET', '/me/authorizations', { token: tokens.client1 })).json.data.length, 0);
  });
});
