#!/usr/bin/env bash
# Génère les preuves texte (appels curl réels) dans preuves/.
# Les captures d'écran Bruno/Postman demandées par le TP restent à faire par l'équipe.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${OUT:-preuves}
PORT=${PORT:-3999}
B="http://localhost:$PORT/v1"
mkdir -p "$OUT"

export DB_PATH=preuves.db
# Bloc 2 : l'API exige un jeton. Le script génère ses propres secrets aléatoires (pas besoin de .env).
export JWT_SECRET; JWT_SECRET=$(node -e 'console.log(require("node:crypto").randomBytes(48).toString("base64url"))')
export DEMO_PASSWORD; DEMO_PASSWORD="demo-$(node -e 'console.log(require("node:crypto").randomBytes(9).toString("base64url"))')"
node src/seed.js > /dev/null
LOG_SQL=1 PORT=$PORT RATE_LIMIT_PER_MINUTE=150 node src/server.js >> "$OUT/.server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null; rm -f preuves.db preuves.db-*' EXIT
until curl -s "$B/restaurants" >/dev/null; do sleep 0.2; done
login() { curl -s -X POST "$B/auth/login" -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"$DEMO_PASSWORD\"}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).accessToken))'; }
CLIENT="Authorization: Bearer $(login client1@miamzy.test)"
ADMIN="Authorization: Bearer $(login admin@miamzy.test)"
LIVREUR1="Authorization: Bearer $(login livreur1@miamzy.test)"
LIVREUR2="Authorization: Bearer $(login livreur2@miamzy.test)"

show() { # show <fichier> <titre> <args curl...>
  local f="$OUT/$1"; shift; local title="$1"; shift
  { echo "### $title"; echo "\$ curl $*" | sed -E 's/Bearer [A-Za-z0-9_.-]+/Bearer <jeton>/g'; echo; curl -s -i "$@" | grep -v -E '^(Date|ETag|Connection|Keep-Alive|Content-Length):'; echo; echo; } >> "$f"
}
J='Content-Type: application/json'
rm -f "$OUT"/*.txt

# Étape 1 — les cinq routes
F=etape1-routes.txt
show $F "1. Lister les commandes (admin)" "$B/orders?pageSize=3" -H "$ADMIN"
show $F "2. Obtenir une commande (admin)" "$B/orders/1" -H "$ADMIN"
show $F "3. Créer une commande (201 + Location)" -X POST "$B/restaurants/1/orders" -H "$J" -H "$CLIENT" -d '{"items":[{"dishId":1,"quantity":2},{"dishId":2,"quantity":1}]}'
NEW=$(sqlite3 preuves.db 'SELECT MAX(id) FROM orders' 2>/dev/null || echo 5001)
show $F "4. Payer la commande" -X POST "$B/orders/$NEW/payments" -H "$J" -H "$CLIENT" -H 'Idempotency-Key: 9b2f4c1e-demo-etape1' -d '{"method":"card"}'
show $F "5. Profil utilisateur" "$B/users/1" -H "$CLIENT"

# Étape 2 — trois erreurs, même forme
F=etape2-erreurs.txt
show $F "Commande inexistante -> 404" "$B/orders/999999" -H "$ADMIN"
show $F "Panier vide -> 422" -X POST "$B/restaurants/1/orders" -H "$J" -H "$CLIENT" -d '{"items":[]}'
show $F "JSON illisible -> 400 (pas 500)" -X POST "$B/restaurants/1/orders" -H "$J" -H "$CLIENT" -d '{"items": [,'

# Étape 3 — 100 000 éléments demandés
F=etape3-pagination.txt
: > "$OUT/.server.log"
{ echo "### pageSize=100000 -> 100 éléments max (admin)"; echo "\$ curl '$B/orders?pageSize=100000' -H 'Authorization: Bearer <jeton admin>'"; echo
  curl -s "$B/orders?pageSize=100000" -H "$ADMIN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log("éléments renvoyés :",j.data.length);console.log("pagination :",JSON.stringify(j.pagination));console.log("links :",JSON.stringify(j.links))})'
  echo; echo "### Requêtes SQL réellement envoyées à la base"; grep -a '\[SQL\]' "$OUT/.server.log"; } >> "$OUT/$F"

# Étape 4 — paiement rejoué 3 fois
F=etape4-idempotence.txt
show $F "Création d'une commande à payer" -X POST "$B/restaurants/2/orders" -H "$J" -H "$CLIENT" -d '{"items":[{"dishId":8,"quantity":1}]}'
ORD=$(sqlite3 preuves.db 'SELECT MAX(id) FROM orders' 2>/dev/null)
for i in 1 2 3; do show $F "Envoi n°$i, même clé" -X POST "$B/orders/$ORD/payments" -H "$J" -H "$CLIENT" -H 'Idempotency-Key: 7d1e0c5a-retry-demo' -d '{"method":"card"}'; done
show $F "Nouvelle clé sur la même commande -> 409, pas de 2e débit" -X POST "$B/orders/$ORD/payments" -H "$J" -H "$CLIENT" -H 'Idempotency-Key: 11111111-new-key' -d '{"method":"card"}'
show $F "Sans clé -> 400" -X POST "$B/orders/$ORD/payments" -H "$J" -H "$CLIENT" -d '{"method":"card"}'
{ echo "### Table payments pour la commande $ORD"; sqlite3 -header -column preuves.db "SELECT * FROM payments WHERE order_id = $ORD"; } >> "$OUT/$F"

# Étape 5 — profil sans fuite
F=etape5-profil.txt
show $F "Profil renvoyé par l'API" "$B/users/1" -H "$CLIENT"
{ echo "### Ce que contient la base pour l'utilisateur 1"; sqlite3 -header -line preuves.db 'SELECT * FROM users WHERE id = 1'; } >> "$OUT/$F"

# Étape 7 — même commande avec / sans code promo
F=etape7-promo.txt
show $F "Sans code promo" -X POST "$B/restaurants/1/orders" -H "$J" -H "$CLIENT" -d '{"items":[{"dishId":1,"quantity":2}]}'
show $F "Avec code promo BIENVENUE10" -X POST "$B/restaurants/1/orders" -H "$J" -H "$CLIENT" -d '{"items":[{"dishId":1,"quantity":2}],"promoCode":"BIENVENUE10"}'

# Étape 6 — boucle de 200 requêtes (le limiteur est à 150/min pour ce script)
F=etape6-rate-limit.txt
{ echo "### 200 requêtes GET /v1/orders/1 avec X-Api-Key: client-A (limite : 150 par minute et par client)"
  for i in $(seq 1 200); do curl -s -o /dev/null -w '%{http_code}\n' -H "$ADMIN" -H 'X-Api-Key: client-A' "$B/orders/1"; done | sort | uniq -c
  echo; echo "### Réponse 429 complète"; curl -s -i -H "$ADMIN" -H 'X-Api-Key: client-A' "$B/orders/1" | grep -v -E '^(Date|ETag|Connection|Keep-Alive|Content-Length):'
  echo; echo; echo "### Pendant ce temps, client-B n'est pas bloqué"; curl -s -o /dev/null -w '%{http_code}\n' -H "$ADMIN" -H 'X-Api-Key: client-B' "$B/orders/1"; } >> "$OUT/$F"

# Étape 9 (bonus) — deux livreurs simulés
F=etape9-livreurs.txt
{ echo "### Livreur 1 (id 3) normal : 3 positions, livreur 2 (id 4) qui s'emballe : 50 envois d'affilée"
  for i in 1 2 3; do curl -s -o /dev/null -w 'livreur 1 -> %{http_code}\n' -X PUT -H "$J" -H "$LIVREUR1" -d "{\"lat\":45.76$i,\"lng\":4.835}" "$B/couriers/3/position"; done
  for i in $(seq 1 50); do curl -s -o /dev/null -w '%{http_code}\n' -X PUT -H "$J" -H "$LIVREUR2" -d '{"lat":45.75,"lng":4.85}' "$B/couriers/4/position"; done | sort | uniq -c | sed 's/^/livreur 2 : /'
  curl -s -o /dev/null -w 'livreur 1 après la rafale -> %{http_code}\n' -X PUT -H "$J" -H "$LIVREUR1" -d '{"lat":45.77,"lng":4.836}' "$B/couriers/3/position"
  echo; echo "### Le client lit la position du livreur 1 (id 3)"; curl -s "$B/couriers/3/position" -H "$CLIENT"; echo; } >> "$OUT/$F"

# Étape 8 — tests verts, puis rouges après sabotage
F=etape8-tests.txt
{ echo "### npm test (tout est en place)"; npm test 2>&1 | grep -E '^ *(✔|✖)|^ℹ (tests|pass|fail)' || true
  for s in pagination idempotence fuite; do
    echo; echo "### Sabotage : $s (protection retirée -> un test doit passer au rouge)"
    bash scripts/sabotage.sh "$s" 2>&1 | grep -E '^(✖|ℹ (pass|fail))' || true
  done; } >> "$OUT/$F"

rm -f "$OUT/.server.log"
echo "Preuves écrites dans $OUT/ :"; ls "$OUT"
