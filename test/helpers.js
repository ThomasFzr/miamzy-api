// Outils communs aux tests : une base en mémoire, un serveur sur un port libre,
// et des comptes de démo connectés. Aucun secret réel : la clé est générée à chaque lancement.
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { seed } from '../src/seed.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export const DEMO_PASSWORD = `test-${randomBytes(9).toString('base64url')}`;
export const ACCOUNTS = {
  client1: 'client1@miamzy.test', client2: 'client2@miamzy.test',
  courier1: 'livreur1@miamzy.test', courier2: 'livreur2@miamzy.test', admin: 'admin@miamzy.test',
};

export async function startServer({ env = {}, ...options } = {}) {
  const config = loadConfig({ JWT_SECRET: randomBytes(48).toString('base64url'), ...env });
  const db = openDb(':memory:');
  await seed(db, { demoPassword: DEMO_PASSWORD });
  const logs = [];
  const server = createApp(db, config, { authLog: (line) => logs.push(line), ...options }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://localhost:${server.address().port}/v1`;

  const call = async (method, path, { body, headers = {}, raw, token } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
  };

  const login = async (email, password = DEMO_PASSWORD) => {
    const res = await call('POST', '/auth/login', { body: { email, password } });
    assert.equal(res.status, 200, `connexion de ${email} : ${res.text}`);
    return res.json.accessToken;
  };

  const tokens = {};
  for (const [name, email] of Object.entries(ACCOUNTS)) tokens[name] = await login(email);
  return { db, server, call, login, tokens, config, logs };
}

export function assertErrorShape(res, status, code) {
  assert.equal(res.status, status, res.text);
  assert.deepEqual(Object.keys(res.json), ['error']);
  assert.equal(res.json.error.code, code);
  assert.equal(typeof res.json.error.message, 'string');
  assert.ok(res.json.error.message.length > 10, 'le message doit expliquer quoi faire');
}
