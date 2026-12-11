// Bonus étape 12 : une fausse appli partenaire « NutriApp », pour voir le parcours en vrai.
//   1. Lancer l'API (npm start), puis : node scripts/nutriapp-demo.js
//   2. Ouvrir http://localhost:4000/ et cliquer « Connecter mon compte Miamzy ».
// NutriApp est un client PUBLIC : elle n'a pas de secret. Elle protège l'échange du code avec PKCE
// (code_verifier gardé chez elle, seule son empreinte code_challenge passe dans le navigateur).
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

const API = process.env.MIAMZY_URL ?? 'http://localhost:3000';
const PORT = 4000;
const REDIRECT = `http://localhost:${PORT}/callback`;
const pending = new Map(); // state -> code_verifier (une session par parcours)
let accessToken = null;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const euros = (c) => `${(c / 100).toFixed(2).replace('.', ',')} €`;
function html(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>NutriApp</title>
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:2.5rem auto;padding:0 1rem;color:#1d1d1f}
h1{font-size:1.3rem;color:#2a6f97}table{border-collapse:collapse;width:100%}td,th{padding:.3rem .5rem;border-bottom:1px solid #ddd;text-align:left}
.ok{color:#1d6f42}.ko{color:#b00020}a.btn{display:inline-block;background:#2a6f97;color:#fff;padding:.6rem 1rem;border-radius:.4rem;text-decoration:none}</style>
</head><body><p><strong>NutriApp</strong> · appli partenaire de démonstration</p>${body}</body></html>`);
}

async function showOrders(res, title) {
  const r = await fetch(`${API}/v1/orders?pageSize=5`, { headers: { Authorization: `Bearer ${accessToken}` } });
  const body = await r.json();
  if (!r.ok) {
    return html(res, 200, `<h1>${esc(title)}</h1><p class="ko">Miamzy refuse : HTTP ${r.status} ${esc(body.error?.code)}<br>${esc(body.error?.message)}</p>
<p><a class="btn" href="/start">Reconnecter mon compte Miamzy</a></p>`);
  }
  const rows = body.data.map((o) => `<tr><td>#${o.id}</td><td>Restaurant ${o.restaurantId}</td><td>${euros(o.totalCents)}</td><td>${o.createdAt.slice(0, 10)}</td></tr>`).join('');
  html(res, 200, `<h1>${esc(title)}</h1><p class="ok">Accès accordé par le client : ${body.pagination.totalItems} commandes lisibles (5 dernières).</p>
<table><tr><th>Commande</th><th>Restaurant</th><th>Montant</th><th>Date</th></tr>${rows}</table>`);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/') {
      return html(res, 200, `<h1>Suivez votre alimentation</h1><p>NutriApp peut importer vos commandes Miamzy.</p>
<p><a class="btn" href="/start">Connecter mon compte Miamzy</a></p>`);
    }
    if (url.pathname === '/start') {
      const state = randomBytes(16).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      pending.set(state, verifier);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const params = new URLSearchParams({
        response_type: 'code', client_id: 'nutriapp', redirect_uri: REDIRECT, state,
        code_challenge: challenge, code_challenge_method: 'S256',
      });
      res.writeHead(302, { Location: `${API}/oauth/authorize?${params}` });
      return res.end();
    }
    if (url.pathname === '/callback') {
      const state = url.searchParams.get('state');
      const verifier = pending.get(state);
      pending.delete(state);
      if (!verifier) return html(res, 400, '<h1>Parcours inconnu</h1><p class="ko">state invalide : requête refusée.</p>');
      if (url.searchParams.get('error')) {
        return html(res, 200, `<h1>Vous avez refusé</h1><p class="ko">Miamzy a répondu : ${esc(url.searchParams.get('error'))}. NutriApp n'a reçu aucun accès.</p>`);
      }
      const r = await fetch(`${API}/v1/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', code: url.searchParams.get('code'), client_id: 'nutriapp', redirect_uri: REDIRECT, code_verifier: verifier }),
      });
      const body = await r.json();
      if (!r.ok) return html(res, 400, `<h1>Échange refusé</h1><p class="ko">${esc(body.error?.message)}</p>`);
      accessToken = body.accessToken;
      return showOrders(res, 'Compte Miamzy connecté');
    }
    if (url.pathname === '/orders' && accessToken) return showOrders(res, 'Vos commandes Miamzy');
    html(res, 404, '<h1>Page introuvable</h1>');
  } catch (err) {
    html(res, 500, `<h1>Erreur</h1><p class="ko">${esc(err.message)}</p>`);
  }
}).listen(PORT, () => console.log(`NutriApp (démo) sur http://localhost:${PORT} — API Miamzy : ${API}`));
