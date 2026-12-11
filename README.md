# Miamzy API — TP Web services (chapitre 1 et bloc 2)

API REST de livraison de repas : lister et lire les commandes, en créer une dans un restaurant,
la payer, lire le profil d'un utilisateur. Depuis le bloc 2, l'API est **sécurisée** : comptes,
rôles, jetons JWT, propriété des données, anti-force brute, recherche sans injection, jetons
partenaires en lecture seule.

Node.js 24 + Express 5 + SQLite (module `node:sqlite` intégré à Node) + `jsonwebtoken`.
Mots de passe hachés avec `scrypt` (intégré à Node).

## Lancer

```bash
npm install
npm run init-env  # crée .env (ignoré par Git) : clé de signature et mot de passe de démo ALÉATOIRES
npm run seed      # crée miamzy.db : 25 restaurants, 200 utilisateurs, 5 000 commandes, comptes de démo
npm start         # http://localhost:3000/v1   (contrat : http://localhost:3000/openapi.yaml)
```

`npm run init-env` affiche le mot de passe des comptes de démo ; il est aussi dans `.env`
(`DEMO_PASSWORD`). Le fichier `.env.example` liste les variables, sans valeurs.

### Comptes de démo

Créés par `npm run seed`, tous avec le mot de passe `DEMO_PASSWORD` du fichier `.env` :

| E-mail | Rôle | Id |
|---|---|---|
| `client1@miamzy.test` | client | 1 |
| `client2@miamzy.test` | client | 2 |
| `livreur1@miamzy.test` | livreur (`courier`) | 3 |
| `livreur2@miamzy.test` | livreur (`courier`) | 4 |
| `admin@miamzy.test` | admin | 5 |

Les autres utilisateurs (6 à 200) ont un mot de passe aléatoire que personne ne connaît.
Aucun admin ne peut être créé par l'API.

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `JWT_SECRET` | **obligatoire** | clé de signature des jetons, 32 caractères minimum (sinon l'API refuse de démarrer) |
| `DEMO_PASSWORD` | **obligatoire pour le seed** | mot de passe des comptes de démo, 12 caractères minimum |
| `TOKEN_TTL_SECONDS` | `900` | durée de vie d'un jeton (15 min) |
| `PORT` | `3000` | port HTTP |
| `DB_PATH` | `miamzy.db` | fichier SQLite |
| `RATE_LIMIT_PER_MINUTE` | `120` | limite par client (clé `X-Api-Key`, sinon IP) |
| `COURIER_LIMIT_PER_MINUTE` | `20` | limite par livreur |
| `LOGIN_MAX_FAILURES` / `LOGIN_LOCK_SECONDS` | `5` / `900` | blocage d'un compte après des échecs de connexion |
| `LOG_SQL` | — | `1` affiche chaque requête SQL envoyée à la base |

## Tester

```bash
npm test                              # 20 tests : 8 du TP 1 + 12 attaques du bloc 2 (base en mémoire)
bash scripts/sabotage.sh jeton        # retire une protection : au moins un test doit passer au rouge
#   TP 1   : pagination | idempotence | fuite
#   Bloc 2 : jeton | idor | role | injection | bruteforce | pkce
npm run preuves:bloc2                 # régénère les preuves du bloc 2 dans preuves/bloc2/ (captures PNG si Chrome est installé)
npm run preuves                       # régénère les preuves curl du TP 1 dans preuves/
```

Les tests et les scripts de preuves génèrent leurs propres secrets : ils n'ont pas besoin de `.env`.
`scripts/sabotage.sh` restaure toujours `src/` à la fin.

## Utiliser l'API

```bash
# 1. Se connecter (remplacez <DEMO_PASSWORD> par la valeur du fichier .env)
TOKEN=$(curl -s -X POST localhost:3000/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"client1@miamzy.test","password":"<DEMO_PASSWORD>"}' | jq -r .accessToken)

# 2. Appeler une route protégée
curl localhost:3000/v1/orders -H "Authorization: Bearer $TOKEN"
curl -X POST localhost:3000/v1/restaurants/1/orders -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"items":[{"dishId":1,"quantity":2}],"promoCode":"BIENVENUE10"}'
curl -X POST localhost:3000/v1/orders/5001/payments -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" -d '{"method":"card"}'
```

### Bonus : l'écran d'autorisation (OAuth 2 + PKCE)

```bash
npm start                         # l'API sur le port 3000
node scripts/nutriapp-demo.js     # une fausse appli partenaire sur http://localhost:4000
```

Ouvrez http://localhost:4000, cliquez « Connecter mon compte Miamzy », connectez-vous avec
`client1@miamzy.test` sur la page de Miamzy, puis « Autoriser » : NutriApp affiche vos commandes.
Retirez l'accès avec `DELETE /v1/me/authorizations/{id}` : NutriApp est refusée (`/orders`).

## Routes

Toutes sous `/v1`. Sans jeton : `401`. Rôle non autorisé : `403`. Ressource d'un autre : `404`.

| Besoin | Méthode et URL | Rôles |
|---|---|---|
| S'inscrire | `POST /auth/register` | public |
| Se connecter | `POST /auth/login` | public |
| Chercher un restaurant | `GET /restaurants?q=piz` | public |
| Lister les commandes | `GET /orders?page=1&pageSize=20` | client (les siennes), livreur (celles qu'il livre), admin (toutes) |
| Obtenir une commande | `GET /orders/{orderId}` | idem |
| Changer le statut | `PATCH /orders/{orderId}` `{"status":"delivered"}` | livreur assigné, admin |
| Créer une commande | `POST /restaurants/{restaurantId}/orders` | client |
| Payer une commande | `POST /orders/{orderId}/payments` + `Idempotency-Key` | client (sa commande) |
| Mon compte | `GET /me` | client, livreur, admin |
| Profil | `GET` / `PATCH /users/{userId}` | soi-même, admin |
| Position livreur | `PUT` / `GET /couriers/{courierId}/position` | livreur (la sienne) / tous les comptes |
| Toutes les commandes | `GET /admin/orders` | admin |
| Jetons partenaires | `POST /admin/partner-tokens`, `DELETE /admin/partner-tokens/{id}` | admin |
| Commandes d'un restaurant | `GET /restaurants/{restaurantId}/orders` | admin, partenaire de ce restaurant |
| (Bonus) Écran d'autorisation | `GET` / `POST /oauth/authorize` (page HTML, hors `/v1`) | public |
| (Bonus) Échanger le code | `POST /oauth/token` | public (code + PKCE) |
| (Bonus) Mes autorisations | `GET /me/authorizations`, `DELETE /me/authorizations/{id}` | client |

Prix en **centimes d'euro** (entiers), dates en **ISO 8601 UTC**. Toutes les erreurs ont la forme
`{ "error": { "code", "message", "details"? } }`. Le détail est dans [`openapi.yaml`](openapi.yaml).

## Organisation du dépôt

```
openapi.yaml          contrat (2.0.0 depuis le bloc 2)
src/app.js            routes, règles métier, contrôles d'accès
src/auth.js           jetons JWT, vérification, rôles, anti-force brute
src/passwords.js      hachage scrypt des mots de passe
src/oauth.js          bonus : écran d'autorisation, échange du code, révocation
src/config.js         lecture des secrets (variables d'environnement)
src/errors.js         format d'erreur unique
src/rateLimit.js      limiteur de débit
src/serializers.js    liste blanche des champs qui sortent de l'API
src/db.js             schéma SQLite
src/seed.js           données de test et comptes de démo
test/api.test.js      tests du TP 1 (toujours verts, avec jeton)
test/security.test.js tests de sécurité du bloc 2 (une attaque par test)
scripts/              init-env, génération des preuves, sabotage, nutriapp-demo (bonus)
preuves/              sorties curl du TP 1
preuves/bloc2/        sorties curl du bloc 2 (étapes 1 à 11) et captures du bonus (étape 12)
DECISIONS.md          journal de décisions (TP 1, puis bloc 2)
PROMPTS.md            journal des prompts IA
REPONSES.md           partie 1 du TP 1 (études de cas)
REPONSES-BLOC2.md     partie 1 du bloc 2 (études de cas)
.env.example          variables d'environnement, sans valeurs
```
