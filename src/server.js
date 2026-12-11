import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadConfig, ConfigError } from './config.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) { console.error(`Démarrage impossible : ${err.message}`); process.exit(1); }
  throw err;
}

const db = openDb(undefined, { logSql: process.env.LOG_SQL === '1' });
const { n } = db.prepare('SELECT COUNT(*) AS n FROM orders').get();
if (n === 0) console.warn('Base vide : lancez `npm run seed` d\'abord.');

const port = Number(process.env.PORT ?? 3000);
createApp(db, config).listen(port, () => console.log(`Miamzy API sur http://localhost:${port} (contrat : /openapi.yaml)`));
