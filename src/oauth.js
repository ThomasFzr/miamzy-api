// Bloc 2, bonus étape 12 : l'écran d'autorisation (OAuth 2, « authorization code » + PKCE).
//
// Le parcours, vu par le client :
//  1. L'appli partenaire (NutriApp) ouvre /oauth/authorize?client_id=…&redirect_uri=…&state=…
//     &code_challenge=…&code_challenge_method=S256 dans le navigateur.
//  2. Miamzy affiche « NutriApp souhaite lire vos commandes ». Le client se connecte SUR LA PAGE
//     DE MIAMZY (NutriApp ne voit jamais son mot de passe) et clique Autoriser ou Refuser.
//  3. Autoriser : Miamzy redirige vers l'adresse de retour ENREGISTRÉE avec un code à usage unique,
//     valable 60 s. Refuser : redirection avec error=access_denied.
//  4. NutriApp échange le code contre un jeton (POST /v1/oauth/token) en prouvant, avec PKCE,
//     que c'est bien elle qui a lancé le parcours. Le jeton ne permet que de lire les commandes
//     de CE client.
//  5. Le client voit ses accords (GET /v1/me/authorizations) et peut en retirer un
//     (DELETE /v1/me/authorizations/{id}) : le jeton est refusé dès la requête suivante.
import express from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError, validation } from './errors.js';
import { issueConsentToken } from './auth.js';
import { verifyPassword, dummyHash } from './passwords.js';

const CODE_TTL_MS = 60_000;
const SCOPE = 'orders:read';
const sha256 = (v) => createHash('sha256').update(v).digest();
const b64url = (buf) => Buffer.from(buf).toString('base64url');

// Tout ce qui est réaffiché dans la page passe par ici (state, nom de l'appli…) : pas de XSS.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(res, status, body) {
  // La page ne doit pas pouvoir être affichée dans le cadre d'un autre site (clickjacking :
  // un site piège qui ferait cliquer « Autoriser » à l'insu du client).
  res.status(status).set({
    'Content-Type': 'text/html; charset=utf-8',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  }).send(`<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Miamzy — Autorisation</title>
<style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}
h1{font-size:1.3rem}.scope{background:#f4f4f6;border-radius:.5rem;padding:.75rem 1rem}
label{display:block;margin:.6rem 0 .2rem}input{width:100%;padding:.5rem;box-sizing:border-box}
.actions{display:flex;gap:.5rem;margin-top:1rem}button{flex:1;padding:.6rem;border-radius:.4rem;border:1px solid #888;font-size:1rem}
button[value=allow]{background:#1d6f42;color:#fff;border-color:#1d6f42}.error{color:#b00020}</style></head>
<body>${body}</body></html>`);
}

export function mountOAuthPublic(app, { db, config, guard }) {
  const q = {
    client: db.prepare('SELECT id, name, redirect_uri FROM oauth_clients WHERE id = ?'),
    user: db.prepare('SELECT id, role, password_hash FROM users WHERE email = ?'),
    insertCode: db.prepare(`INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at)
                            VALUES (?, ?, ?, ?, ?, ?)`),
    code: db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?'),
    useCode: db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL'),
    insertGrant: db.prepare('INSERT INTO oauth_grants (id, client_id, user_id, scope, created_at) VALUES (?, ?, ?, ?, ?)'),
  };

  // Vérifie les paramètres du lien. Tant que client_id et redirect_uri ne sont pas validés,
  // on n'y redirige JAMAIS : sinon n'importe qui ferait de Miamzy un tremplin vers son site.
  function readRequest(src) {
    const client = typeof src.client_id === 'string' ? q.client.get(src.client_id) : undefined;
    if (!client) return { fatal: 'Application inconnue.' };
    if (src.redirect_uri !== client.redirect_uri) return { fatal: 'Adresse de retour non enregistrée pour cette application.' };
    const problems = [];
    if (src.response_type !== undefined && src.response_type !== 'code') problems.push('response_type doit valoir « code »');
    if (src.code_challenge_method !== 'S256') problems.push('code_challenge_method doit valoir S256');
    if (typeof src.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(src.code_challenge)) problems.push('code_challenge invalide');
    if (typeof src.state !== 'string' || src.state.length < 8 || src.state.length > 200) problems.push('state requis (8 à 200 caractères)');
    return { client, problems, state: src.state, codeChallenge: src.code_challenge };
  }

  const redirectTo = (uri, params) => `${uri}?${new URLSearchParams(params)}`;

  function form({ client, state, codeChallenge }, error) {
    const hidden = { client_id: client.id, redirect_uri: client.redirect_uri, state, code_challenge: codeChallenge, code_challenge_method: 'S256' };
    return `<h1>${esc(client.name)} souhaite lire vos commandes</h1>
<p class="scope">Si vous acceptez, <strong>${esc(client.name)}</strong> pourra <strong>lire la liste de vos commandes</strong>
(restaurant, montant, date, statut). Elle ne pourra ni commander, ni payer, ni voir votre e-mail ou votre téléphone.
Vous pourrez retirer cet accès à tout moment.</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/authorize">
${Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('\n')}
<label for="email">E-mail Miamzy</label><input id="email" name="email" type="email" autocomplete="username">
<label for="password">Mot de passe</label><input id="password" name="password" type="password" autocomplete="current-password">
<div class="actions"><button type="submit" name="decision" value="deny">Refuser</button>
<button type="submit" name="decision" value="allow">Autoriser</button></div>
</form>`;
  }

  app.get('/oauth/authorize', (req, res) => {
    const r = readRequest(req.query);
    if (r.fatal) return page(res, 400, `<h1>Lien d'autorisation invalide</h1><p class="error">${esc(r.fatal)}</p>`);
    if (r.problems.length) return res.redirect(303, redirectTo(r.client.redirect_uri, { error: 'invalid_request', error_description: r.problems.join(' ; '), ...(r.state ? { state: r.state } : {}) }));
    page(res, 200, form(r));
  });

  app.post('/oauth/authorize', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
    const r = readRequest(req.body ?? {});
    if (r.fatal) return page(res, 400, `<h1>Lien d'autorisation invalide</h1><p class="error">${esc(r.fatal)}</p>`);
    if (r.problems.length) return res.redirect(303, redirectTo(r.client.redirect_uri, { error: 'invalid_request', state: r.state ?? '' }));

    // Refuser : on n'a même pas besoin du mot de passe.
    if (req.body.decision !== 'allow') {
      return res.redirect(303, redirectTo(r.client.redirect_uri, { error: 'access_denied', state: r.state }));
    }

    // Autoriser : le client prouve qui il est, avec la MÊME protection anti-force brute que /login.
    const email = String(req.body.email ?? '').trim().toLowerCase();
    const password = String(req.body.password ?? '');
    const retryAfter = guard.check(email, req.ip);
    if (retryAfter) {
      res.set('Retry-After', String(retryAfter));
      return page(res, 429, form(r, `Trop d'essais de connexion. Réessayez dans ${retryAfter} s.`));
    }
    const user = q.user.get(email);
    const ok = await verifyPassword(password, user?.password_hash ?? await dummyHash());
    if (!user || !ok) {
      guard.failure(email, req.ip);
      return page(res, 401, form(r, 'E-mail ou mot de passe incorrect.'));
    }
    guard.success(email);
    if (user.role !== 'client') return page(res, 403, form(r, 'Seul un compte client peut partager ses commandes.'));

    const code = b64url(randomBytes(32));
    q.insertCode.run(b64url(sha256(code)), r.client.id, user.id, r.client.redirect_uri, r.codeChallenge,
      new Date(Date.now() + CODE_TTL_MS).toISOString());
    res.redirect(303, redirectTo(r.client.redirect_uri, { code, state: r.state }));
  });

  // Étape 4 du parcours : le partenaire échange le code contre un jeton.
  // OAuth 2 envoie normalement ce formulaire en x-www-form-urlencoded ; on accepte aussi le JSON.
  app.post('/v1/oauth/token', express.urlencoded({ extended: false, limit: '10kb' }), (req, res) => {
    const { grant_type: grantType, code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier } = req.body ?? {};
    const invalid = (msg) => new ApiError(400, 'INVALID_GRANT', msg);
    if (grantType !== 'authorization_code') {
      throw validation([{ field: 'grant_type', issue: 'valeur attendue : authorization_code' }]);
    }
    if (typeof code !== 'string' || typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      throw invalid('Code ou code_verifier manquant ou mal formé.');
    }
    const codeHash = b64url(sha256(code));
    const row = q.code.get(codeHash);
    // Même message pour tous les cas : on ne dit pas à un attaquant ce qui cloche.
    const generic = 'Code d\'autorisation invalide, expiré ou déjà utilisé. Recommencez le parcours d\'autorisation.';
    if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) throw invalid(generic);
    if (row.client_id !== clientId || row.redirect_uri !== redirectUri) throw invalid(generic);
    // PKCE : seul celui qui a créé code_challenge connaît code_verifier.
    const expected = Buffer.from(row.code_challenge);
    const actual = Buffer.from(b64url(sha256(verifier)));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid(generic);
    // Usage unique, même si deux requêtes arrivent en même temps (UPDATE … AND used_at IS NULL).
    if (q.useCode.run(new Date().toISOString(), codeHash).changes !== 1) throw invalid(generic);

    const grantId = randomUUID();
    q.insertGrant.run(grantId, row.client_id, row.user_id, SCOPE, new Date().toISOString());
    res.set('Cache-Control', 'no-store').json({
      accessToken: issueConsentToken(config, { grantId, clientId: row.client_id, userId: row.user_id }),
      tokenType: 'Bearer',
      expiresIn: config.partnerTokenTtlSeconds,
      scope: SCOPE,
    });
  });
}

export function mountOAuthPrivate(route, { db }) {
  const q = {
    grants: db.prepare(`SELECT g.id, g.client_id, c.name, g.scope, g.created_at FROM oauth_grants g
                        JOIN oauth_clients c ON c.id = g.client_id
                        WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.created_at DESC`),
    grant: db.prepare('SELECT id, user_id, revoked_at FROM oauth_grants WHERE id = ?'),
    revoke: db.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
  };

  // Le client voit les applications qu'il a autorisées…
  route('get', '/v1/me/authorizations', ['client'], (req, res) => {
    res.json({
      data: q.grants.all(req.auth.userId).map((g) => ({
        id: g.id, clientId: g.client_id, clientName: g.name, scope: g.scope.split(' '), createdAt: g.created_at,
      })),
    });
  });

  // … et retire un accès. L'accord d'un autre client : 404, comme s'il n'existait pas.
  route('delete', '/v1/me/authorizations/:grantId', ['client'], (req, res) => {
    const grant = q.grant.get(String(req.params.grantId));
    if (!grant || grant.user_id !== req.auth.userId) {
      throw new ApiError(404, 'AUTHORIZATION_NOT_FOUND', 'Aucune autorisation avec cet id sur votre compte.');
    }
    q.revoke.run(new Date().toISOString(), grant.id);
    res.status(204).end();
  });
}
