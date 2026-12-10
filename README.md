# Miamzy API — TP Web services, chapitre 1

API REST de livraison de repas : lister et lire les commandes, en créer une dans un restaurant,
la payer, lire le profil d'un utilisateur. Node.js 24 + Express 5 + SQLite (module `node:sqlite`
intégré à Node, aucune dépendance native à compiler).

## Lancer

```bash
npm install
npm run seed      # crée miamzy.db : 25 restaurants, 200 utilisateurs, 5 000 commandes
npm start         # http://localhost:3000/v1   (contrat : http://localhost:3000/openapi.yaml)
```

Variables d'environnement (toutes facultatives) :

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | port HTTP |
| `DB_PATH` | `miamzy.db` | fichier SQLite |
| `RATE_LIMIT_PER_MINUTE` | `120` | limite par client (clé `X-Api-Key`, sinon IP) |
| `COURIER_LIMIT_PER_MINUTE` | `20` | limite par livreur (bonus) |
| `LOG_SQL` | — | `1` affiche chaque requête SQL envoyée à la base |

## Tester

```bash
npm test                              # 8 tests automatisés, base SQLite en mémoire
bash scripts/sabotage.sh pagination   # retire une protection : un test doit passer au rouge
bash scripts/sabotage.sh idempotence  # idem pour le double paiement
bash scripts/sabotage.sh fuite        # idem pour le profil
npm run preuves                       # régénère les preuves curl dans preuves/
```

`scripts/sabotage.sh` restaure toujours `src/app.js` à la fin.

## Routes

| Besoin | Méthode et URL | Succès |
|---|---|---|
| Lister les commandes | `GET /v1/orders?page=1&pageSize=20[&userId=]` | 200 |
| Obtenir une commande | `GET /v1/orders/{orderId}` | 200 |
| Créer une commande | `POST /v1/restaurants/{restaurantId}/orders` | 201 + `Location` |
| Payer une commande | `POST /v1/orders/{orderId}/payments` + en-tête `Idempotency-Key` | 201 |
| Profil utilisateur | `GET /v1/users/{userId}` | 200 |
| Bonus : position livreur | `PUT` / `GET /v1/couriers/{courierId}/position` | 200 |

Prix en **centimes d'euro** (entiers), dates en **ISO 8601 UTC**. Toutes les erreurs ont la forme
`{ "error": { "code", "message", "details"? } }`. Le détail est dans [`openapi.yaml`](openapi.yaml).

Exemple :

```bash
curl -X POST localhost:3000/v1/restaurants/1/orders -H 'Content-Type: application/json' \
  -d '{"userId":12,"items":[{"dishId":1,"quantity":2}],"promoCode":"BIENVENUE10"}'
curl -X POST localhost:3000/v1/orders/5001/payments -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"method":"card"}'
```

## Organisation du dépôt

```
openapi.yaml        contrat (écrit avant le code)
src/app.js          routes et règles métier
src/errors.js       format d'erreur unique
src/rateLimit.js    limiteur de débit
src/serializers.js  liste blanche des champs qui sortent de l'API
src/db.js           schéma SQLite
src/seed.js         données de test
test/api.test.js    filet de sécurité (étape 8)
scripts/            génération des preuves, sabotage
preuves/            sorties curl des étapes 1 à 9
DECISIONS.md        journal de décisions
PROMPTS.md          journal des prompts IA
REPONSES.md         partie 1 (études de cas)
```
