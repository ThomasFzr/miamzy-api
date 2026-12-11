// Bloc 2, étape 9 : crée le fichier .env (ignoré par Git) avec des valeurs ALÉATOIRES.
// Chaque membre du groupe lance `npm run init-env` sur sa machine : aucun secret ne
// circule dans le dépôt. On ne l'écrase jamais s'il existe déjà.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const path = new URL('../.env', import.meta.url);
if (existsSync(path)) {
  console.log('.env existe déjà : rien à faire. Supprimez-le pour en générer un nouveau.');
  process.exit(0);
}
const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
const values = {
  JWT_SECRET: randomBytes(48).toString('base64url'),      // 64 caractères aléatoires (384 bits)
  DEMO_PASSWORD: randomBytes(12).toString('base64url'),   // 16 caractères
};
const content = example.replace(/^(\w+)=$/gm, (line, key) => (key in values ? `${key}=${values[key]}` : line));
writeFileSync(path, content, { mode: 0o600 });
console.log('.env créé avec une clé de signature et un mot de passe de démo aléatoires.');
console.log(`Mot de passe des comptes de démo : ${values.DEMO_PASSWORD}`);
