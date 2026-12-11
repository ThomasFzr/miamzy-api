#!/usr/bin/env bash
# Prouve que les tests PEUVENT échouer. On retire volontairement une protection,
# on lance les tests (au moins un doit passer au rouge), puis on restaure le code.
#   TP 1   : bash scripts/sabotage.sh pagination | idempotence | fuite
#   Bloc 2 : bash scripts/sabotage.sh jeton | idor | role | injection | bruteforce | pkce
set -uo pipefail
cd "$(dirname "$0")/.."
BAK=$(mktemp -d); cp -R src "$BAK/"
trap 'rm -rf src; cp -R "$BAK/src" src; rm -rf "$BAK"' EXIT

# replace <fichier> <texte exact> <remplacement> : échoue si le texte n'est pas trouvé.
replace() {
  node -e '
    const fs = require("node:fs");
    const [file, from, to] = process.argv.slice(1);
    const src = fs.readFileSync(file, "utf8");
    if (!src.includes(from)) { console.error("Sabotage impossible : texte introuvable dans " + file); process.exit(1); }
    fs.writeFileSync(file, src.replace(from, to));
  ' "$@" || exit 2
}

case "${1:-}" in
  # ---------- TP 1 ----------
  pagination)  replace src/app.js 'Math.min(requested, PAGE_SIZE_MAX)' 'requested' ;;   # plus de plafond
  idempotence) replace src/app.js 'if (seen) {' 'if (false) {' ;;                       # clé ignorée
  fuite)       replace src/app.js "res.json(out.publicUser(row));" "res.json(q.userPrivate.get(userId));" ;;
  # ---------- Bloc 2 ----------
  jeton)       # on LIT le jeton au lieu de le VÉRIFIER (incident 3 du cours)
               replace src/auth.js 'jwt.verify(match[1], config.jwtSecret, { algorithms: ALGORITHMS, issuer: ISSUER, audience: AUDIENCE })' 'jwt.decode(match[1])' ;;
  idor)        # plus de contrôle de propriétaire : tout client voit toutes les commandes
               replace src/app.js 'return order.user_id === auth.userId; // [garde:propriétaire]' 'return true;' ;;
  role)        # l'inscription recopie le rôle envoyé par le client
               replace src/app.js "VALUES (?, ?, ?, ?, ?, 'client', ?)\`)," "VALUES (?, ?, ?, ?, ?, ?, ?)\`)," &&
               replace src/app.js 'mail, phone ?? null, passwordHash, new Date()' 'mail, phone ?? null, passwordHash, body.role ?? "client", new Date()' ;;
  injection)   # la recherche colle le texte reçu dans la requête SQL
               replace src/app.js 'q.searchRestaurants.all(pattern, SEARCH_LIMIT)' "db.prepare(\"SELECT id, name, city FROM restaurants WHERE name LIKE '%\" + raw + \"%' LIMIT 20\").all()" ;;
  bruteforce)  # plus de compteur d'échecs à la connexion
               replace src/app.js 'const retryAfter = guard.check(email, req.ip);' 'const retryAfter = 0;' ;;
  pkce)        # bonus : on ne vérifie plus le code_verifier, un code volé suffit
               replace src/oauth.js 'if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid(generic);' '' ;;
  *) echo "usage: $0 pagination|idempotence|fuite|jeton|idor|role|injection|bruteforce|pkce"; exit 2 ;;
esac
echo ">>> Protection sabotée : $1"
node --test "test/**/*.test.js" 2>&1 | grep -E '^(✔|✖|ℹ (pass|fail))|^  (✔|✖)'
