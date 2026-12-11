import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { ApiError } from './errors.js';

export const ROLES = ['client', 'courier', 'admin', 'partner'];
const ISSUER = 'miamzy-api';
const AUDIENCE = 'miamzy';
// Bloc 2, étape 3 : on n'accepte QU'UN algorithme. Un jeton "alg": "none" (sans signature)
// ou signé autrement est refusé par jwt.verify, avant même de lire son contenu.
const ALGORITHMS = ['HS256'];

// ---------- Émission ----------
// Étape 2 : le jeton contient le strict nécessaire (qui, quel rôle, jusqu'à quand).
// Jamais d'e-mail, de téléphone ni de mot de passe : un JWT est signé, pas chiffré,
// n'importe qui peut le décoder.
export function issueUserToken(config, user) {
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    algorithm: 'HS256', subject: String(user.id), expiresIn: config.tokenTtlSeconds,
    issuer: ISSUER, audience: AUDIENCE, jwtid: randomUUID(),
  });
}

// Étape 10 : jeton partenaire LIMITÉ — à qui (ce partenaire), à quoi (lire les commandes
// d'UN restaurant), pour combien de temps (exp). Son id (jti) est en base pour pouvoir
// le révoquer sans toucher aux autres partenaires.
export function issuePartnerToken(config, { id, restaurantId }) {
  return jwt.sign({ role: 'partner', scope: ['orders:read'], restaurantId }, config.jwtSecret, {
    algorithm: 'HS256', subject: `partner:${id}`, expiresIn: config.partnerTokenTtlSeconds,
    issuer: ISSUER, audience: AUDIENCE, jwtid: id,
  });
}

// Bonus étape 12 : jeton émis APRÈS l'accord du client. Limité à ce client (ownerId),
// à la lecture de SES commandes, et révocable par lui (jti = id de l'accord en base).
export function issueConsentToken(config, { grantId, clientId, userId }) {
  return jwt.sign({ role: 'partner', scope: ['orders:read'], ownerId: userId, clientId }, config.jwtSecret, {
    algorithm: 'HS256', subject: `oauth:${clientId}:${userId}`, expiresIn: config.partnerTokenTtlSeconds,
    issuer: ISSUER, audience: AUDIENCE, jwtid: grantId,
  });
}

// ---------- Vérification ----------
const unauthorized = (code, message) =>
  new ApiError(401, code, message, { headers: { 'WWW-Authenticate': 'Bearer realm="miamzy"' } });

export function authenticate({ config, isPartnerTokenActive }) {
  return function authenticateMiddleware(req, res, next) {
    const header = req.get('Authorization');
    if (!header) {
      throw unauthorized('AUTH_REQUIRED', 'Jeton manquant. Connectez-vous (POST /v1/auth/login) puis envoyez Authorization: Bearer <jeton>.');
    }
    const match = /^Bearer ([A-Za-z0-9_\-.]+)$/.exec(header);
    if (!match) throw unauthorized('INVALID_TOKEN', 'En-tête Authorization invalide : format attendu « Bearer <jeton> ».');

    let payload;
    try {
      // VÉRIFIER, pas seulement lire : signature, algorithme, expiration, émetteur, audience.
      payload = jwt.verify(match[1], config.jwtSecret, { algorithms: ALGORITHMS, issuer: ISSUER, audience: AUDIENCE });
    } catch (err) {
      if (err.name === 'TokenExpiredError') throw unauthorized('TOKEN_EXPIRED', 'Jeton expiré. Reconnectez-vous pour en obtenir un nouveau.');
      throw unauthorized('INVALID_TOKEN', 'Jeton invalide. Reconnectez-vous pour en obtenir un nouveau.');
    }
    if (!ROLES.includes(payload.role) || !payload.sub) throw unauthorized('INVALID_TOKEN', 'Jeton invalide. Reconnectez-vous pour en obtenir un nouveau.');

    if (payload.role === 'partner') {
      if (!isPartnerTokenActive(payload.jti)) throw unauthorized('TOKEN_REVOKED', 'Cet accès a été révoqué. Il faut demander une nouvelle autorisation.');
      req.auth = {
        role: 'partner', partnerId: payload.jti, scope: payload.scope ?? [],
        restaurantId: payload.restaurantId, ownerId: payload.ownerId,
      };
    } else {
      req.auth = { role: payload.role, userId: Number(payload.sub) };
    }
    next();
  };
}

// Étape 5 : contrôle de rôle. Placé sur chaque route via `route()` dans app.js,
// qui REFUSE de démarrer si une route protégée est déclarée sans liste de rôles.
export function allow(...roles) {
  if (roles.length === 0) throw new Error('allow() sans rôle : une route doit dire qui y a droit.');
  return function allowMiddleware(req, res, next) {
    if (!req.auth) throw unauthorized('AUTH_REQUIRED', 'Jeton manquant.');
    if (!roles.includes(req.auth.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'Votre compte n\'a pas le droit d\'effectuer cette action.');
    }
    next();
  };
}

// ---------- Étape 6 : connexion qu'on ne peut pas forcer ----------
// Deux compteurs d'échecs, en mémoire :
// - PAR COMPTE : 5 échecs => compte bloqué 15 min, même avec le bon mot de passe.
//   Il compte aussi les e-mails inexistants, sinon le blocage trahirait qui a un compte.
// - PAR IP : 20 échecs / 15 min, contre un attaquant qui essaie UN mot de passe
//   sur des milliers de comptes (credential stuffing).
export function loginGuard({ maxFailures, lockSeconds, ipMaxFailures, log = console.warn }) {
  const accounts = new Map(); // email -> { failures, lockedUntil }
  const ips = new Map();      // ip -> { failures, resetAt }
  const now = () => Date.now();

  function check(email, ip) {
    const a = accounts.get(email);
    if (a?.lockedUntil > now()) return Math.ceil((a.lockedUntil - now()) / 1000);
    const i = ips.get(ip);
    if (i && i.resetAt > now() && i.failures >= ipMaxFailures) return Math.ceil((i.resetAt - now()) / 1000);
    return 0;
  }

  function failure(email, ip) {
    let a = accounts.get(email);
    // On repart de zéro quand le blocage est terminé, ou quand le premier échec date
    // de plus de 15 min (4 fautes de frappe en un mois ne doivent pas bloquer un compte).
    const expired = a && (a.lockedUntil ? a.lockedUntil <= now() : a.firstAt + lockSeconds * 1000 <= now());
    if (!a || expired) a = { failures: 0, firstAt: now(), lockedUntil: 0 };
    a.failures++;
    if (a.failures >= maxFailures) a.lockedUntil = now() + lockSeconds * 1000;
    accounts.set(email, a);

    let i = ips.get(ip);
    if (!i || i.resetAt <= now()) i = { failures: 0, resetAt: now() + lockSeconds * 1000 };
    i.failures++;
    ips.set(ip, i);

    // Journal : qui, d'où, combien. JAMAIS le mot de passe tenté (souvent un vrai
    // mot de passe mal tapé, ou celui d'un autre site). L'e-mail est masqué.
    log(`[auth] échec de connexion compte=${maskEmail(email)} ip=${ip} échecs=${a.failures}${a.lockedUntil ? ` -> compte bloqué ${lockSeconds} s` : ''}`);
  }

  function success(email) { accounts.delete(email); }

  return { check, failure, success };
}

export function maskEmail(email) {
  const [user, domain] = String(email).split('@');
  return `${user.slice(0, 2)}***@${domain ?? '?'}`;
}
