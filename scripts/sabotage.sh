#!/usr/bin/env bash
# Étape 8 : prouve que les tests PEUVENT échouer. On retire volontairement une protection,
# on lance les tests (ils doivent être rouges), puis on restaure le code.
#   bash scripts/sabotage.sh pagination | idempotence | fuite
set -uo pipefail
cd "$(dirname "$0")/.."
BAK=$(mktemp); cp src/app.js "$BAK"
trap 'cp "$BAK" src/app.js; rm -f "$BAK"' EXIT

case "${1:-pagination}" in
  pagination)  sed -i.tmp 's/Math.min(requested, PAGE_SIZE_MAX)/requested/' src/app.js ;;          # plus de plafond
  idempotence) sed -i.tmp 's/if (seen) {/if (false) {/' src/app.js ;;                                # clé ignorée
  fuite)       sed -i.tmp "s/SELECT id, first_name, last_name, created_at FROM users/SELECT * FROM users/; s/res.json(out.publicUser(row))/res.json(row)/" src/app.js ;;
  *) echo "usage: $0 pagination|idempotence|fuite"; exit 2 ;;
esac
rm -f src/app.js.tmp
echo ">>> Protection sabotée : $1"
node --test 2>&1 | grep -E '^(✔|✖|ℹ (pass|fail))|^  (✔|✖)'
