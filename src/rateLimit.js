import { sendError } from './errors.js';

// Étape 6 : limiteur à fenêtre fixe, en mémoire.
// - `keyFn` dit QUI on compte (clé d'API si fournie, sinon IP).
// - Monté AVANT les routes : une requête refusée ne touche jamais la base.
// - Chaque client a son propre compteur : bloquer l'un ne ralentit pas l'autre.
// Limite connue : en mémoire = un compteur par serveur. Sur 3 serveurs, il faut un
// compteur partagé (Redis INCR + EXPIRE), voir DECISIONS.md.
export function rateLimit({ limit, windowMs, keyFn, name = 'global' }) {
  const hits = new Map(); // clé -> { count, resetAt }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, windowMs);
  sweep.unref();

  return function rateLimitMiddleware(req, res, next) {
    const key = `${name}:${keyFn(req)}`;
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;

    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.set({
      'RateLimit-Limit': String(limit),
      'RateLimit-Remaining': String(Math.max(0, limit - entry.count)),
      'RateLimit-Reset': String(resetSeconds),
    });

    if (entry.count > limit) {
      return sendError(res, 429, 'RATE_LIMITED',
        `Trop de requêtes : ${limit} autorisées par ${windowMs / 1000} s. Réessayez dans ${resetSeconds} s.`,
        { headers: { 'Retry-After': String(resetSeconds) } });
    }
    next();
  };
}

export const clientKey = (req) => {
  const apiKey = req.get('X-Api-Key');
  return apiKey ? `key:${apiKey}` : `ip:${req.ip}`;
};
