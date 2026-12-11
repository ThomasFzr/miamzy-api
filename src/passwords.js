import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

// Bloc 2, étape 1 : mots de passe hachés avec scrypt (intégré à Node).
// scrypt est LENT et GOURMAND EN MÉMOIRE exprès : ~200 ms et 128 Mo par essai.
// Avec SHA-256, une carte graphique teste des milliards de mots de passe par seconde ;
// avec scrypt, quelques-uns. Paramètres recommandés par l'OWASP : N=2^17, r=8, p=1.
// Le sel (aléatoire, propre à chaque compte) empêche les tables précalculées et
// donne deux hachés différents pour deux comptes qui ont le même mot de passe.
const scryptAsync = promisify(scrypt);
const DEFAULT = { N: 2 ** 17, r: 8, p: 1 };
const KEYLEN = 32;
const maxmem = (N, r) => 256 * N * r; // marge au-dessus des 128 * N * r requis

export async function hashPassword(password, { N, r, p } = DEFAULT) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEYLEN, { N, r, p, maxmem: maxmem(N, r) });
  // Les paramètres sont stockés avec le haché : on pourra les durcir plus tard
  // sans casser les comptes existants.
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem: maxmem(N, r) });
  return timingSafeEqual(actual, expected); // comparaison en temps constant
}

// Haché d'un mot de passe que personne ne connaît : sert à faire le même calcul
// quand l'e-mail n'existe pas, pour que le temps de réponse ne trahisse rien.
let dummy;
export async function dummyHash() {
  dummy ??= await hashPassword(randomBytes(32).toString('hex'));
  return dummy;
}
