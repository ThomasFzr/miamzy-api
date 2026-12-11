#!/usr/bin/env bash
# Bloc 2 : génère les preuves texte (appels curl réels) dans preuves/bloc2/.
# Le script crée sa propre base et ses propres secrets ALÉATOIRES : il n'a pas besoin de .env
# et n'écrit aucun secret réel dans les preuves.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${OUT:-preuves/bloc2}
PORT=${PORT:-3997}
PORT_COURT=$((PORT + 1))
B="http://localhost:$PORT/v1"
mkdir -p "$OUT"
rm -f "$OUT"/*.txt "$OUT"/*.png

export DB_PATH=preuves-bloc2.db
export JWT_SECRET; JWT_SECRET=$(node -e 'console.log(require("node:crypto").randomBytes(48).toString("base64url"))')
export DEMO_PASSWORD; DEMO_PASSWORD="demo-$(node -e 'console.log(require("node:crypto").randomBytes(9).toString("base64url"))')"
LOG="$OUT/.server.log"
node src/seed.js > /dev/null
SERVER=; SERVER_COURT=
trap 'kill $SERVER $SERVER_COURT 2>/dev/null; wait 2>/dev/null; rm -f preuves-bloc2.db preuves-bloc2.db-* "$LOG"' EXIT
wait_up() { # wait_up <url> <pid> : attend que le serveur réponde, abandonne s'il s'est arrêté
  for _ in $(seq 100); do curl -s "$1" >/dev/null && return 0; kill -0 "$2" 2>/dev/null || break; sleep 0.2; done
  echo "Le serveur ne démarre pas :"; cat "$LOG"; exit 1
}
RATE_LIMIT_PER_MINUTE=10000 PORT=$PORT node src/server.js >> "$LOG" 2>&1 &
SERVER=$!; wait_up "$B/restaurants" $SERVER
# Second serveur, même base et même clé, mais jetons valables 2 secondes : pour prouver l'expiration.
RATE_LIMIT_PER_MINUTE=10000 TOKEN_TTL_SECONDS=2 PORT=$PORT_COURT node src/server.js >> "$LOG" 2>&1 &
SERVER_COURT=$!; wait_up "http://localhost:$PORT_COURT/v1/restaurants" $SERVER_COURT
: > "$LOG"

J='Content-Type: application/json'
FILTRE='^(Date|ETag|Connection|Keep-Alive|Content-Length|RateLimit-[A-Za-z]+):'
# show <fichier> <titre> <args curl...> : la requête, puis la réponse complète (statut, en-têtes, corps).
show() {
  local f="$OUT/$1"; shift; local title="$1"; shift
  { echo "### $title"; echo "\$ curl $*" | sed -E -e 's/Bearer [A-Za-z0-9_.-]+/Bearer <jeton>/g' -e "s/$DEMO_PASSWORD/<DEMO_PASSWORD>/g"; echo
    curl -s -i "$@" | { grep -v -E "$FILTRE" || true; }; echo; echo; } >> "$f"
}
note() { echo "$2" >> "$OUT/$1"; echo >> "$OUT/$1"; }
login() { curl -s -X POST "$1/auth/login" -H "$J" -d "{\"email\":\"$2\",\"password\":\"$DEMO_PASSWORD\"}" | jq -r .accessToken; }
decode() { node -e 'const p=process.argv[1].split(".")[1];console.log(JSON.stringify(JSON.parse(Buffer.from(p,"base64url")),null,2))' "$1"; }
sql() { sqlite3 -header -column "$DB_PATH" "$1"; }

CLIENT1=$(login "$B" client1@miamzy.test); CLIENT2=$(login "$B" client2@miamzy.test)
LIVREUR1=$(login "$B" livreur1@miamzy.test); ADMIN=$(login "$B" admin@miamzy.test)
A() { echo "Authorization: Bearer $1"; }

# ---------------------------------------------------------------- Étape 1
F=etape1-comptes.txt
note $F "Comptes de démo : client1@miamzy.test, client2@miamzy.test (clients), livreur1@ et livreur2@miamzy.test (livreurs), admin@miamzy.test (admin). Mot de passe : DEMO_PASSWORD (aléatoire, généré pour ce script)."
show $F "Inscription en envoyant \"role\": \"admin\" -> le compte est créé en client" -X POST "$B/auth/register" -H "$J" \
  -d '{"email":"eve@mail.fr","password":"un-mot-de-passe-solide","firstName":"Eve","lastName":"Pirate","role":"admin"}'
{ echo "### Table users (extrait) : aucun mot de passe lisible, seulement un haché scrypt salé"
  sql "SELECT id, email, role, substr(password_hash, 1, 60) || '…' AS password_hash FROM users WHERE id <= 5 OR email = 'eve@mail.fr'"
  echo; echo "### Deux comptes, même mot de passe de démo -> deux hachés différents (sel aléatoire)"
  sql "SELECT COUNT(DISTINCT password_hash) AS hach_distincts, COUNT(*) AS comptes FROM users WHERE id <= 5"
  echo; echo "### Comptes dont le mot de passe n'est PAS un haché scrypt"
  sql "SELECT COUNT(*) AS n FROM users WHERE password_hash NOT LIKE 'scrypt\$%'"
  echo; echo "### Répartition des rôles"; sql "SELECT role, COUNT(*) AS n FROM users GROUP BY role"; echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 2
F=etape2-connexion.txt
show $F "Bons identifiants -> 200 + jeton" -X POST "$B/auth/login" -H "$J" -d "{\"email\":\"client1@miamzy.test\",\"password\":\"$DEMO_PASSWORD\"}"
{ echo "### Contenu du jeton (décodé : un JWT est signé, pas chiffré, d'où l'absence de donnée sensible)"
  decode "$CLIENT1"; echo; } >> "$OUT/$F"
show $F "Mauvais mot de passe -> 401" -X POST "$B/auth/login" -H "$J" -d '{"email":"livreur2@miamzy.test","password":"azerty123"}'
show $F "Compte inexistant -> 401, MÊME message" -X POST "$B/auth/login" -H "$J" -d '{"email":"personne@mail.fr","password":"azerty123"}'
show $F "Route du TP 1 sans jeton -> 401" "$B/orders"
COURT=$(login "http://localhost:$PORT_COURT/v1" client1@miamzy.test)
note $F "Jeton obtenu sur un serveur configuré avec TOKEN_TTL_SECONDS=2 (même clé), puis attente de 3 secondes."
sleep 3
show $F "Jeton expiré -> 401" "$B/orders" -H "$(A "$COURT")"

# ---------------------------------------------------------------- Étape 3
F=etape3-jeton-falsifie.txt
TAMPER=$(node -e '
  const [h, p, s] = process.argv[1].split(".");
  const data = { ...JSON.parse(Buffer.from(p, "base64url")), role: "admin" };
  console.log([h, Buffer.from(JSON.stringify(data)).toString("base64url"), s].join("."));' "$CLIENT1")
NONE=$(node -e '
  const p = JSON.parse(Buffer.from(process.argv[1].split(".")[1], "base64url")); p.role = "admin";
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  console.log(b({ alg: "none", typ: "JWT" }) + "." + b(p) + ".");' "$CLIENT1")
OTHER=$(node -e '
  const jwt = require("jsonwebtoken");
  console.log(jwt.sign({ role: "admin" }, "une-autre-cle-de-signature-de-32-caracteres!", { algorithm: "HS256", subject: "5", issuer: "miamzy-api", audience: "miamzy", expiresIn: 600 }));')
{ echo "### Jeton client d'origine, décodé"; decode "$CLIENT1"; echo
  echo "### Jeton modifié à la main (role: admin), signature d'origine conservée"; decode "$TAMPER"; echo; } >> "$OUT/$F"
show $F "1. Rôle changé à la main -> 401" "$B/admin/orders" -H "Authorization: Bearer $TAMPER"
show $F "2. Jeton sans signature (alg: none) -> 401" "$B/admin/orders" -H "Authorization: Bearer $NONE"
show $F "3. Jeton signé avec une autre clé -> 401" "$B/admin/orders" -H "Authorization: Bearer $OTHER"
{ echo "### La ligne qui VÉRIFIE le jeton (src/auth.js)"; grep -n "jwt.verify" src/auth.js; echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 4
F=etape4-chacun-ses-commandes.txt
ORDER1=$(curl -s -X POST "$B/restaurants/1/orders" -H "$J" -H "$(A "$CLIENT1")" -d '{"items":[{"dishId":1,"quantity":1}]}' | jq .id)
note $F "Commande $ORDER1 créée par client1 (id 1). Mêmes requêtes avec client1 puis client2 (id 2)."
for who in 1 2; do
  T=$([ $who = 1 ] && echo "$CLIENT1" || echo "$CLIENT2")
  { echo "================ client$who ================"
    echo "### GET /v1/orders?pageSize=100 : les userId présents dans la liste"
    curl -s "$B/orders?pageSize=100" -H "$(A "$T")" | jq -c '{totalItems: .pagination.totalItems, userIdsPresents: ([.data[].userId] | unique)}'
    echo; echo "### GET /v1/orders?userId=1 (tentative de lire les commandes de client1)"
    curl -s "$B/orders?userId=1&pageSize=100" -H "$(A "$T")" | jq -c '{userIdsPresents: ([.data[].userId] | unique)}'; echo; } >> "$OUT/$F"
  show $F "client$who : GET /v1/orders/$ORDER1" "$B/orders/$ORDER1" -H "$(A "$T")"
  show $F "client$who : GET /v1/users/1" "$B/users/1" -H "$(A "$T")"
done
show $F "client2 : payer la commande $ORDER1 de client1 -> refusé" -X POST "$B/orders/$ORDER1/payments" -H "$J" -H "$(A "$CLIENT2")" -H 'Idempotency-Key: 3f1c9a2e-idor-demo' -d '{"method":"card"}'
{ echo "### Table payments pour la commande $ORDER1 (aucun paiement) et son statut"
  sql "SELECT COUNT(*) AS paiements FROM payments WHERE order_id = $ORDER1"
  sql "SELECT id, user_id, status FROM orders WHERE id = $ORDER1"; echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 5
F=etape5-routes-reservees.txt
{ echo "### Admin : GET /v1/admin/orders -> 200 (toutes les commandes de tous les clients)"
  curl -s -o /dev/null -w 'HTTP %{http_code}\n' "$B/admin/orders" -H "$(A "$ADMIN")"
  curl -s "$B/admin/orders?pageSize=5" -H "$(A "$ADMIN")" | jq -c '{pagination, userIds: [.data[].userId]}'; echo; } >> "$OUT/$F"
show $F "Client : GET /v1/admin/orders -> 403" "$B/admin/orders" -H "$(A "$CLIENT1")"
show $F "Sans jeton : GET /v1/admin/orders -> 401" "$B/admin/orders"
PAID=$(sql "SELECT id FROM orders WHERE status = 'paid' AND courier_id = 3 AND user_id = 1 LIMIT 1" | tail -1 | tr -d ' ')
show $F "Client : passer sa commande $PAID à « livrée » -> 403" -X PATCH "$B/orders/$PAID" -H "$J" -H "$(A "$CLIENT1")" -d '{"status":"delivered"}'
show $F "Livreur assigné (livreur1) : passer la commande $PAID à « livrée » -> 200" -X PATCH "$B/orders/$PAID" -H "$J" -H "$(A "$LIVREUR1")" -d '{"status":"delivered"}'

# ---------------------------------------------------------------- Étape 6
F=etape6-force-brute.txt
: > "$LOG"
{ echo "### Série de 6 appels sur client2@miamzy.test : 5 mauvais mots de passe, puis le BON"
  for p in azerty soleil123 motdepasse 123456789 password1; do
    printf 'essai "%s" -> ' "$p"; curl -s -X POST "$B/auth/login" -H "$J" -d "{\"email\":\"client2@miamzy.test\",\"password\":\"$p\"}" -w ' HTTP %{http_code}\n'
  done; echo; } >> "$OUT/$F"
show $F "6e appel, avec le BON mot de passe -> 429 + Retry-After" -X POST "$B/auth/login" -H "$J" -d "{\"email\":\"client2@miamzy.test\",\"password\":\"$DEMO_PASSWORD\"}"
{ echo "### Un autre compte n'est pas bloqué (client1, bon mot de passe)"
  curl -s -o /dev/null -w 'HTTP %{http_code}\n' -X POST "$B/auth/login" -H "$J" -d "{\"email\":\"client1@miamzy.test\",\"password\":\"$DEMO_PASSWORD\"}"
  echo; echo "### Journal du serveur : chaque échec est noté, e-mail masqué, JAMAIS le mot de passe"
  grep -a '\[auth\]' "$LOG"
  echo; echo "### Recherche des mots de passe tentés dans le journal"
  for p in azerty soleil123 motdepasse 123456789 password1 "$DEMO_PASSWORD"; do grep -ac -- "$p" "$LOG" || true; done | paste -sd' ' - | sed 's/^/occurrences : /'
  echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 7
F=etape7-champs.txt
show $F "1. client2 modifie son profil en envoyant \"role\": \"admin\" -> le rôle ne change pas" -X PATCH "$B/users/2" -H "$J" -H "$(A "$CLIENT2")" -d '{"firstName":"Hugo","role":"admin"}'
{ echo "### En base"; sql "SELECT id, email, role FROM users WHERE id = 2"; echo; } >> "$OUT/$F"
show $F "2. Quantité négative -> 422" -X POST "$B/restaurants/1/orders" -H "$J" -H "$(A "$CLIENT2")" -d '{"items":[{"dishId":1,"quantity":-3}]}'
show $F "3. Commande en envoyant son propre prix (et un statut, et le userId d'un autre) -> tout est ignoré" -X POST "$B/restaurants/1/orders" -H "$J" -H "$(A "$CLIENT2")" \
  -d '{"items":[{"dishId":1,"quantity":2,"unitPriceCents":1}],"totalCents":0,"status":"paid","userId":1}'
{ echo "### Prix réel du plat 1 en base"; sql "SELECT id, name, price_cents FROM dishes WHERE id = 1"; echo; } >> "$OUT/$F"
PAID2=$(sql "SELECT id FROM orders WHERE status = 'paid' AND courier_id = 3 LIMIT 1" | tail -1 | tr -d ' ')
show $F "4. Statut de commande qui n'existe pas -> 422" -X PATCH "$B/orders/$PAID2" -H "$J" -H "$(A "$LIVREUR1")" -d '{"status":"teleportee"}'

# ---------------------------------------------------------------- Étape 8
F=etape8-recherche.txt
show $F "?q=piz -> les pizzerias" "$B/restaurants?q=piz"
show $F "?q=' OR '1'='1 -> 0 résultat" "$B/restaurants?q=%27%20OR%20%271%27%3D%271"
{ echo "### La ligne de code qui construit la requête (src/app.js) : le texte reçu est un PARAMÈTRE"
  grep -n -A1 "searchRestaurants: db.prepare" src/app.js; grep -n "searchRestaurants.all" src/app.js
  echo; echo "### Toutes les requêtes du projet : recherche d'une concaténation avec une donnée reçue"
  echo "\$ grep -rnE \"(prepare|exec|query)\\(.*(\\+ *(req|body|raw|q\\b)|\\\$\\{(req|body|raw))\" src/"
  grep -rnE "(prepare|exec|query)\(.*(\+ *(req|body|raw|q\b)|\\\$\{(req|body|raw))" src/ || echo "(aucun résultat)"
  echo; echo "Les seules interpolations \${…} dans du SQL sont des CONSTANTES du code (liste de colonnes ORDER_COLS) :"
  grep -n 'ORDER_COLS}' src/app.js | head -3; echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 9
F=etape9-secrets.txt
{ echo "### Nos secrets"
  echo "- JWT_SECRET : clé de signature des jetons (HS256), 64 caractères aléatoires générés par \`npm run init-env\`."
  echo "- DEMO_PASSWORD : mot de passe des comptes de démo."
  echo "- Base de données : SQLite, un fichier local : pas de mot de passe. Avec PostgreSQL, DATABASE_URL irait dans .env."
  echo; echo "### Ils vivent dans .env, ignoré par Git"
  echo "\$ git check-ignore -v .env"; git check-ignore -v .env || echo "(non ignoré !)"
  echo "\$ git ls-files | grep -E '^\\.env'"; git ls-files | grep -E '^\.env' || true
  echo; echo "### Fichier d'exemple versionné, sans valeurs (.env.example)"; cat .env.example
  echo; echo "### Recherche dans TOUT l'historique Git (tous les commits, toutes les branches)"
  echo "\$ git log --all -p | grep -nE '(JWT_SECRET|DEMO_PASSWORD|PASSWORD|SECRET|API_KEY|TOKEN)[A-Z_]* *[=:] *[\"'\\'']?[A-Za-z0-9_+/-]{8,}'"
  git log --all -p | grep -nE "(JWT_SECRET|DEMO_PASSWORD|PASSWORD|SECRET|API_KEY|TOKEN)[A-Z_]* *[=:] *[\"']?[A-Za-z0-9_+/-]{8,}" || echo "(aucun résultat)"
  echo; echo "### Même recherche dans les fichiers actuels du dépôt (commités ou non, hors fichiers ignorés)"
  git ls-files -co --exclude-standard -z | xargs -0 grep -nE "(JWT_SECRET|DEMO_PASSWORD|PASSWORD|SECRET|API_KEY|TOKEN)[A-Z_]* *[=:] *[\"']?[A-Za-z0-9_+/-]{8,}" 2>/dev/null || echo "(aucun résultat)"
  echo "-> Ces lignes ne contiennent aucune valeur : elles GÉNÈRENT une clé aléatoire (crypto.randomBytes) à chaque lancement."
  if [ -f .env ]; then
    echo; echo "### Les valeurs réelles du .env local apparaissent-elles dans l'historique ?"
    while IFS='=' read -r k v; do
      [[ "$k" =~ ^[A-Z_]+$ && -n "$v" ]] || continue
      printf '%s : %s occurrence(s) dans l historique, %s dans les fichiers du dépôt\n' "$k" "$(git log --all -p | grep -cF -- "$v" || true)" "$(git ls-files -co --exclude-standard -z | xargs -0 grep -lF -- "$v" 2>/dev/null | wc -l | tr -d ' ')"
    done < .env
  fi
  echo; echo "### Longueur de clé exigée au démarrage (src/config.js)"; grep -n "MIN_SECRET_LENGTH = " src/config.js
  echo; echo "### Démarrage avec une clé trop courte -> refusé"
  echo "\$ JWT_SECRET=secret node src/server.js"; (JWT_SECRET=secret PORT=0 node src/server.js 2>&1 || true) | head -2
  echo; } >> "$OUT/$F"

# ---------------------------------------------------------------- Étape 10
F=etape10-partenaire.txt
HDR=$(mktemp)
ISSUED=$(curl -s -D "$HDR" -X POST "$B/admin/partner-tokens" -H "$J" -H "$(A "$ADMIN")" -d '{"partnerName":"StatResto","restaurantId":3}')
{ echo "### L'admin émet un jeton partenaire limité au restaurant 3, en lecture des commandes"
  echo "\$ curl -X POST $B/admin/partner-tokens -H 'Authorization: Bearer <jeton admin>' -d '{\"partnerName\":\"StatResto\",\"restaurantId\":3}'"; echo
  tr -d '\r' < "$HDR" | { grep -v -E "$FILTRE" || true; }; echo "$ISSUED"; echo; } >> "$OUT/$F"
rm -f "$HDR"
PARTNER=$(echo "$ISSUED" | jq -r .accessToken); PID=$(echo "$ISSUED" | jq -r .id)
{ echo "### Contenu du jeton partenaire (décodé)"; decode "$PARTNER"; echo; } >> "$OUT/$F"
{ echo "### 1. Lire les commandes du restaurant 3 -> 200 (sans userId : le partenaire ne sait pas QUI a commandé)"
  curl -s -i "$B/restaurants/3/orders?pageSize=3" -H "$(A "$PARTNER")" | { grep -v -E "$FILTRE" || true; }; echo; echo; } >> "$OUT/$F"
PENDING=$(sql "SELECT id FROM orders WHERE restaurant_id = 3 AND status = 'pending' LIMIT 1" | tail -1 | tr -d ' ')
show $F "2a. Créer une commande -> 403" -X POST "$B/restaurants/3/orders" -H "$J" -H "$(A "$PARTNER")" -d '{"items":[{"dishId":1,"quantity":1}]}'
show $F "2b. Payer une commande -> 403" -X POST "$B/orders/$PENDING/payments" -H "$J" -H "$(A "$PARTNER")" -H 'Idempotency-Key: 9d2e-partner-demo' -d '{"method":"card"}'
show $F "3. Lire les commandes du restaurant 4 -> 403" "$B/restaurants/4/orders" -H "$(A "$PARTNER")"
show $F "Révocation de CE partenaire par l'admin -> 204" -X DELETE "$B/admin/partner-tokens/$PID" -H "$(A "$ADMIN")"
show $F "Le même jeton, après révocation -> 401" "$B/restaurants/3/orders" -H "$(A "$PARTNER")"

# ---------------------------------------------------------------- Bonus étape 12
F=etape12-autorisation.txt
MIAMZY_URL="http://localhost:$PORT" node scripts/nutriapp-demo.js > /dev/null 2>&1 &
NUTRI=$!
for _ in $(seq 50); do curl -s http://localhost:4000/ >/dev/null && break; sleep 0.2; done
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
shot() { # shot <fichier.png> <url> : capture d'écran réelle avec Chrome sans interface (si installé)
  [ -x "$CHROME" ] || { echo "(Chrome absent : pas de capture $1)" >> "$OUT/$F"; return 0; }
  local profile; profile=$(mktemp -d)
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$profile" --window-size=640,640 --screenshot="$OUT/$1" "$2" > /dev/null 2>&1 || true
  rm -rf "$profile"
}
form_from() { # transforme l'URL d'autorisation en champs de formulaire curl
  node -e 'for (const [k, v] of new URL(process.argv[1]).searchParams) console.log(`--data-urlencode\n${k}=${v}`)' "$1"
}
{ echo "Parcours réel : la fausse appli partenaire scripts/nutriapp-demo.js (http://localhost:4000) lance"
  echo "le parcours OAuth 2 (code + PKCE) vers l'API. Les clics sont faits par curl, les captures par Chrome."; echo
  echo "### 1. NutriApp redirige le client vers l'écran d'autorisation de Miamzy"; } >> "$OUT/$F"
AUTH=$(curl -s -o /dev/null -w '%{redirect_url}' http://localhost:4000/start)
{ echo "$AUTH"; echo; echo "### La page (en-têtes : elle ne peut pas être affichée dans le cadre d'un autre site)"
  curl -s -i "$AUTH" | tr -d '\r' | sed -n '1,/^$/p' | grep -v -E "$FILTRE"
  echo "Texte de la page : $(curl -s "$AUTH" | grep -o '<h1>[^<]*</h1>' | sed 's/<[^>]*>//g')"
  echo "Capture : etape12-1-ecran-autorisation.png"; echo; } >> "$OUT/$F"
shot etape12-1-ecran-autorisation.png "$AUTH"

DENY=$(curl -s -o /dev/null -w '%{redirect_url}' http://localhost:4000/start)
DENY_FIELDS=(); while IFS= read -r l; do DENY_FIELDS+=("$l"); done < <(form_from "$DENY")
{ echo "### 2a. Le client clique « Refuser » -> retour chez NutriApp avec error=access_denied, aucun code"
  curl -s -i -X POST "http://localhost:$PORT/oauth/authorize" "${DENY_FIELDS[@]}" --data-urlencode decision=deny | tr -d '\r' | grep -E '^HTTP|^Location'
  echo; } >> "$OUT/$F"

ALLOW_FIELDS=(); while IFS= read -r l; do ALLOW_FIELDS+=("$l"); done < <(form_from "$AUTH")
CALLBACK=$(curl -s -o /dev/null -w '%{redirect_url}' -X POST "http://localhost:$PORT/oauth/authorize" "${ALLOW_FIELDS[@]}" \
  --data-urlencode decision=allow --data-urlencode email=client1@miamzy.test --data-urlencode "password=$DEMO_PASSWORD")
{ echo "### 2b. Le client saisit ses identifiants SUR LA PAGE DE MIAMZY et clique « Autoriser »"
  echo "-> 303 vers l'adresse de retour enregistrée, avec un code à usage unique (60 s) :"
  echo "$CALLBACK" | sed -E 's/code=[^&]+/code=<code>/'
  echo; echo "NutriApp échange le code contre un jeton (POST /v1/oauth/token, avec son code_verifier PKCE),"
  echo "puis lit les commandes du client. Capture : etape12-2-acces-accorde.png"; echo; } >> "$OUT/$F"
shot etape12-2-acces-accorde.png "$CALLBACK"
{ echo "### Le même code, rejoué par un attaquant qui l'aurait intercepté (déjà utilisé, et sans le code_verifier de NutriApp) -> refusé"
  CODE=$(node -e 'console.log(new URL(process.argv[1]).searchParams.get("code"))' "$CALLBACK")
  curl -s -X POST "$B/oauth/token" -H "$J" -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"client_id\":\"nutriapp\",\"redirect_uri\":\"http://localhost:4000/callback\",\"code_verifier\":\"$(printf 'x%.0s' $(seq 43))\"}" -w ' HTTP %{http_code}\n'
  echo; } >> "$OUT/$F"

show $F "3. Le client voit ses autorisations" "$B/me/authorizations" -H "$(A "$CLIENT1")"
GRANT=$(curl -s "$B/me/authorizations" -H "$(A "$CLIENT1")" | jq -r '.data[0].id')
show $F "Un AUTRE client tente de retirer cet accès -> 404" -X DELETE "$B/me/authorizations/$GRANT" -H "$(A "$CLIENT2")"
show $F "Le client retire l'accès de NutriApp -> 204" -X DELETE "$B/me/authorizations/$GRANT" -H "$(A "$CLIENT1")"
{ echo "### NutriApp réessaie de lire les commandes avec son jeton -> refusé"
  curl -s http://localhost:4000/orders | grep -o 'HTTP [0-9]* [A-Z_]*'
  echo "Capture : etape12-3-acces-retire.png"; echo; } >> "$OUT/$F"
shot etape12-3-acces-retire.png http://localhost:4000/orders
kill $NUTRI 2>/dev/null || true

# ---------------------------------------------------------------- Étape 11
F=etape11-tests.txt
{ echo "### npm test (TP 1 + bloc 2, une seule commande)"
  npm test 2>&1 | grep -E '^ *(✔|✖)|^ℹ (tests|pass|fail)' || true
  for s in jeton idor role injection bruteforce pkce; do
    echo; echo "### Sabotage : $s (protection retirée -> au moins un test passe au rouge)"
    bash scripts/sabotage.sh "$s" 2>&1 | grep -E '^  ✖|^ℹ (pass|fail)' || true
  done; echo; } >> "$OUT/$F"

echo "Preuves écrites dans $OUT/ :"; ls "$OUT"
