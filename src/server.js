import { openDb } from './db.js';
import { createApp } from './app.js';

const db = openDb(undefined, { logSql: process.env.LOG_SQL === '1' });
const { n } = db.prepare('SELECT COUNT(*) AS n FROM orders').get();
if (n === 0) console.warn('Base vide : lancez `npm run seed` d\'abord.');

const port = Number(process.env.PORT ?? 3000);
createApp(db).listen(port, () => console.log(`Miamzy API sur http://localhost:${port} (contrat : /openapi.yaml)`));
