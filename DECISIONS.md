# Journal de décisions — Miamzy

- **Groupe** : Les Idempotents — Thomas Foltzer
- **Langage / framework** : JavaScript, Node.js 24, Express 5
- **Base de données** : SQLite via `node:sqlite` (intégré à Node)

| Étape | Ce qu'on a décidé | Pourquoi | Ce qu'on a écarté |
|---|---|---|---|
| 0 | Node + Express 5 + SQLite, un seul service. Contrat OpenAPI (`openapi.yaml`) avant le code. Prix en **centimes entiers** (`totalCents`) + `currency: "EUR"`, dates **ISO 8601 UTC**. | Cinq routes : un monolithe tient largement. Express est minimal et connu de toute l'équipe. SQLite = zéro installation, un fichier. Centimes : pas d'erreur d'arrondi des flottants, et le nom du champ dit l'unité (cas 8 : « 2490 € »). ISO 8601 : lisible par `new Date()` partout (cas 8 : « Invalid Date »). Express 5 transmet les exceptions au gestionnaire d'erreurs sans `try/catch`. | Microservices / Kubernetes (inutile à cette taille). PostgreSQL (serveur à installer, sans gain ici). Prix en euros flottants. Timestamps Unix (ambigus : secondes ou millisecondes ?). |
| 1 | Ressources au pluriel, pas de verbe : `GET /v1/orders`, `GET /v1/orders/{id}`, `POST /v1/restaurants/{id}/orders`, `POST /v1/orders/{id}/payments`, `GET /v1/users/{id}`. Version **dans l'URL** (`/v1`). Création → **201** + en-tête `Location`. Seed déterministe (graine fixe) : 25 restaurants, 200 utilisateurs, 5 000 commandes. | Les URL se devinent : on connaît `/orders`, on devine `/orders/42`. Le verbe est la méthode HTTP. Commande créée **dans** un restaurant = sous-ressource. Payer = **créer** un paiement (POST sur une collection), pas « faire une action ». Version dans l'URL : visible dans les logs, testable au navigateur. Seed déterministe : mêmes données à chaque test. | `/createOrder`, `/payOrder` (verbes). Version dans un en-tête `Accept` (invisible, plus dur à tester). `POST /orders` avec `restaurantId` dans le corps (possible, mais moins lisible). Données aléatoires non reproductibles. |
| 2 | Un format unique `{ error: { code, message, details? } }` produit par **une seule** fonction (`sendError` / `errorHandler`). 400 = requête illisible (`INVALID_JSON`, `INVALID_ID`, clé manquante). 404 = ressource ou route absente. 409 = conflit d'état (déjà payée). 422 = JSON lisible mais champs invalides, avec la liste `details[{field, issue}]`. 429 = trop de requêtes. 500 seulement pour un vrai bug, sans détail interne. | `code` stable pour le code client (pas de « E42 », cas 2), `message` pour l'humain (ce qui s'est passé + quoi faire). JSON cassé = faute du client → jamais 500. 422 plutôt que 400 pour le panier vide : la syntaxe est bonne, c'est le contenu qui ne va pas. | `200 { ok: false }` (cas 2). Un format par route. Renvoyer la stack trace. |
| 3 | Pagination **par numéro de page** : `page` (défaut 1), `pageSize` (défaut **20**, max **100**). Au-delà du max : **plafonné**, et la réponse le dit (`pageSizeCappedFrom`). Réponse : `data`, `pagination`, `links.next/prev`. SQL réellement envoyé : `SELECT id, user_id, restaurant_id, status, total_cents, created_at FROM orders ORDER BY id DESC LIMIT ? OFFSET ?` avec `[100, 0]`, puis `SELECT COUNT(*) AS n FROM orders`. | 20 = un écran de mobile. 100 = assez pour le back-office, sans danger pour la base. Plafonner plutôt que refuser : un client mal codé fonctionne quand même, mais la base ne lit jamais plus de 100 lignes. Numéro de page : le back-office veut « page 37 sur 250 », et les commandes passées ne bougent pas. La liste ne renvoie pas les lignes de commande (pas de N+1). | Lire tout puis `slice()` en JS (la base lit quand même 5 000 lignes). Refuser avec 422 (casse inutilement un client). Curseur (meilleur sur des données qui bougent beaucoup ou au-delà de ~100 000 lignes : on y passera si besoin, en ajoutant un paramètre `cursor`). |
| 4 | Clé `Idempotency-Key` **générée par le client** (UUID v4 par intention de paiement), **obligatoire** (sinon 400). Stockée en base (`idempotency_keys`) avec un hash de la requête et la réponse, **24 h**. Même clé + même requête → **même réponse rejouée** (201, même corps, en-tête `Idempotent-Replayed: true`), aucun débit. Même clé + autre requête → 422. Nouvelle clé sur une commande déjà payée → 409. Contraintes `UNIQUE` sur `payments.order_id` et `payments.idempotency_key`. Tout dans **une transaction** : débit, insertion du paiement, passage en `paid`, mémorisation de la clé. | Seul le client sait que deux envois sont « le même clic » (cas 4 : Léa dans le train). Rejouer la même réponse : l'app qui a perdu la 1re réponse reçoit enfin le résultat, sans gérer de cas spécial. Sans clé, on ne peut pas protéger : on refuse. Les `UNIQUE` sont un second filet si deux serveurs reçoivent le même envoi en même temps. Transaction : si le débit échoue, rien n'est enregistré, et la clé n'est pas consommée, donc l'app peut réessayer. | Clé générée par le serveur (le client ne la connaît pas si la réponse se perd). Renvoyer une erreur au 2e envoi (l'app croirait à un échec). Dédoublonner sur « même montant dans la même minute » (bloquerait deux vrais achats identiques). Clé en mémoire (perdue au redémarrage). |
| 5 | Table `users` : `id, first_name, last_name, email, phone, password_hash (scrypt), created_at`. Sortent : `id, firstName, lastNameInitial, memberSince`. Ne sortent jamais : email, téléphone, hash. Garantie : **liste blanche** dans `src/serializers.js`, la requête SQL du profil ne sélectionne même pas les colonnes sensibles, et la commande ne contient que `userId`. Un test vérifie que les valeurs sensibles n'apparaissent dans aucune réponse. | Liste blanche : une colonne ajoutée demain (ex. `iban`) ne sort pas tant que quelqu'un ne l'ajoute pas exprès. « Le front ne l'affiche pas » ne protège rien : tout est visible dans l'onglet Réseau (cas 5). | `delete user.password_hash` (liste noire : on oublie la prochaine colonne). `SELECT *` + filtrage côté front. |
| 6 | On compte **par client** : en-tête `X-Api-Key` s'il est présent, sinon IP. **120 requêtes / minute** (fenêtre fixe). Vérification **avant** toutes les routes, donc avant la base. Réponse : **429** au format d'erreur unique + `Retry-After` + en-têtes `RateLimit-Limit/Remaining/Reset`. Écrit nous-mêmes (~40 lignes) pour pouvoir l'expliquer. **Sur 3 serveurs** : un compteur en mémoire par serveur laisserait passer 3 × 120. Il faut un compteur partagé : Redis, `INCR rl:{client}:{minute}` puis `EXPIRE 60`, atomique, lu par les 3 serveurs (ou la limite gérée par l'API Gateway devant eux). | Usage normal d'une app : quelques requêtes par écran, une dizaine par minute en navigation active ; 120 laisse ×10 de marge pour le back-office. Clé plutôt qu'IP : une école de 800 élèves derrière une IP ne doit pas être bloquée par un seul (cas 6). Refuser avant la base : c'est la base qu'on protège. | Limite par IP seule. Limiter après la requête SQL. Bibliothèque `express-rate-limit` (elle convenait aussi, mais on voulait maîtriser chaque ligne). Bloquer sans dire quand réessayer. |
| 7 | Codes promo : champ **optionnel** `promoCode` à la création ; ajout dans le détail de `subtotalCents`, `discountCents`, `promoCode`. `totalCents` garde son sens : le montant à payer, remise déduite. Remise calculée **une seule fois** côté serveur, arrondie à l'euro-centime inférieur. Code inconnu ou expiré → 422. **Pas de v2** : contrat passé en 1.1.0. | Tout est **ajout** : champ optionnel en entrée, nouveaux champs en sortie. Les 40 000 apps installées ignorent les champs qu'elles ne connaissent pas et n'envoient pas `promoCode` : elles marchent exactement comme avant (le test le vérifie). Rien n'est renommé, retiré ni rendu obligatoire (cas 7). | Renommer `totalCents` en `amountToPayCents`. Rendre `promoCode` obligatoire. Créer une v2 pour un ajout. Laisser le client envoyer le montant remisé. |
| 8 | 8 tests `node:test` (aucune dépendance), lancés par `npm test`, base en mémoire : double paiement (nombre de lignes en base + corps identiques), paiement sans clé, liste plafonnée (100 éléments, page 2 différente), profil sans fuite (valeurs réelles de la base absentes des réponses, y compris la commande), erreurs de même forme (404, 422 panier vide, 400 JSON illisible), promo (montant exact, sans promo inchangé), 429 + `Retry-After` + client B non bloqué, livreurs (bonus). `scripts/sabotage.sh` retire une protection et montre le test rouge. | Chaque test vérifie une **valeur métier** : un montant, un nombre de lignes en base, l'absence d'une donnée. Le test du cas 9 (« status 200 ») serait vert avec le bug. Le sabotage prouve que chaque test peut échouer. | Tester seulement les codes HTTP. Jest ou Mocha (inutile, `node:test` suffit). |
| 9 (bonus) | `PUT /v1/couriers/{id}/position` : on **remplace** la position courante, une ligne par livreur. Le client lit avec `GET`. Limite **par livreur** : 20 / minute (normal : 12/min). Ce limiteur passe avant le limiteur global. | PUT = remplacer, et il est idempotent : renvoyer la même position ne crée rien. Le client veut la dernière position, pas l'historique. Un compteur par livreur : un téléphone fou prend des 429, les autres livreurs ne sont pas touchés (preuve : `preuves/etape9-livreurs.txt`). | `POST` + garder tout l'historique (17 000 lignes par livreur et par jour, inutiles au client). Limite par IP (tous les livreurs d'un même réseau opérateur se bloqueraient entre eux). |

## Limites connues

- Pas d'authentification (bloc 2) : n'importe qui peut lire n'importe quelle commande ou profil, et
  l'id du livreur vient de l'URL. Avec l'authentification, `userId` et `courierId` viendront du jeton.
- Le paiement est simulé (`chargeProvider`). Avec un vrai prestataire, on lui transmettrait aussi
  notre `Idempotency-Key`, pour qu'un débit ne soit jamais rejoué de son côté.
- Les compteurs du limiteur sont en mémoire (voir étape 6 pour le passage à plusieurs serveurs).

---

# Journal de décisions, bloc 2 — Groupe : Les Idempotents (Thomas Foltzer)

- **Bibliothèque JWT** : `jsonwebtoken` 9
- **Hachage des mots de passe** : `scrypt`, intégré à Node (`node:crypto`), paramètres OWASP

## Étape 1 — Comptes et rôles

- **Ce qu'on a décidé** : trois rôles de comptes (`client`, `courier`, `admin`), plus un rôle
  `partner` qui n'existe que dans un jeton (pas de compte). La colonne `users.role` a une contrainte
  `CHECK`. L'inscription (`POST /v1/auth/register`) crée **toujours** un `client` : le rôle est écrit
  en dur dans la requête SQL, et seuls `email`, `password`, `firstName`, `lastName`, `phone` sont lus
  dans le corps. Mot de passe : **scrypt** (N = 2¹⁷, r = 8, p = 1 : ~200 ms et 128 Mo par calcul),
  sel aléatoire de 16 octets par compte, paramètres stockés avec le haché
  (`scrypt$N$r$p$sel$haché`), comparaison en temps constant (`timingSafeEqual`). Jeu de données : 5
  comptes de démo (2 clients, 2 livreurs, 1 admin) dont le mot de passe vient de `DEMO_PASSWORD`.
  **Personne ne peut créer un admin par l'API** : uniquement par le seed, c'est-à-dire par quelqu'un
  qui a déjà accès au serveur et à la base.
- **Pourquoi** : SHA-256 est conçu pour être **rapide** : une carte graphique en calcule des
  milliards par seconde, donc une base volée se casse en quelques heures. scrypt est lent **et**
  gourmand en mémoire exprès, ce qui rend la même attaque des millions de fois plus chère, y compris
  sur carte graphique. Le sel donne deux hachés différents pour deux comptes qui ont le même mot de
  passe (vérifié dans la preuve : 5 comptes, même mot de passe de démo, 5 hachés distincts). scrypt est
  intégré à Node : aucune dépendance native à compiler. Créer un admin par l'API, c'est offrir une
  route à attaquer : un admin n'a besoin d'être créé que quelques fois, par l'équipe.
- **Ce qu'on a écarté, et pourquoi** : SHA-256 ou MD5, même salés (trop rapides). bcrypt (correct,
  mais limité à 72 octets de mot de passe et il faut une dépendance). Argon2id (le meilleur choix
  théorique, mais dépendance native à compiler pour un gain faible ici). Lire `role` dans le corps
  de l'inscription. Une route « créer un admin » protégée par un mot de passe partagé.

**Tableau rôles / droits** (`✓` = autorisé, `soi` = seulement ses propres données, `—` = refusé)

| Action | Sans jeton | client | courier | admin | partner |
|---|---|---|---|---|---|
| S'inscrire, se connecter | ✓ | ✓ | ✓ | ✓ | ✓ |
| Chercher un restaurant (`GET /restaurants`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Lister les commandes (`GET /orders`) | 401 | soi | celles qu'il livre | toutes | 403 |
| Lire une commande | 401 | soi (sinon 404) | celles qu'il livre (sinon 404) | ✓ | 403 |
| Créer une commande | 401 | ✓ (pour lui-même) | 403 | 403 | 403 |
| Payer une commande | 401 | soi (sinon 404) | 403 | 403 | 403 |
| Passer une commande à « livrée » | 401 | 403 | celles qu'il livre, `paid` → `delivered` | ✓ (tout statut) | 403 |
| Lire / modifier un profil, `GET /me` | 401 | soi (sinon 404) | soi (sinon 404) | ✓ | 403 |
| Envoyer sa position | 401 | 403 | soi (sinon 403) | 403 | 403 |
| Lire la position d'un livreur | 401 | ✓ | ✓ | ✓ | 403 |
| Routes `/admin/*` (toutes les commandes, jetons partenaires) | 401 | 403 | 403 | ✓ | 403 |
| Commandes d'un restaurant (`GET /restaurants/{id}/orders`) | 401 | 403 | 403 | ✓ | ce restaurant seulement, sans `userId` (sinon 403) |
| (Bonus) Autoriser une appli, voir / retirer ses accès | 401 | soi | 403 | 403 | 403 |
| (Bonus) Lire les commandes d'un client qui a donné son accord | — | — | — | — | jeton OAuth : `GET /orders`, ce client seulement |

## Étape 2 — Une connexion qui rend un jeton

- **Ce qu'on a décidé** : `POST /v1/auth/login` renvoie `{ accessToken, tokenType: "Bearer",
  expiresIn: 900 }`. Le jeton contient **seulement** `sub` (id), `role`, `iat`, `exp`, `iss`
  (`miamzy-api`), `aud` (`miamzy`) et `jti`. Signature **HS256**, clé de 64 caractères aléatoires.
  Durée de vie **15 minutes** (`TOKEN_TTL_SECONDS`, configurable pour tester l'expiration). Jeton
  expiré : `401 TOKEN_EXPIRED`, le client se reconnecte. Mauvais mot de passe **et** compte inconnu :
  même code (`401`), même corps, et même temps de calcul : pour un e-mail inconnu, on calcule quand
  même un scrypt sur un haché factice. Toutes les routes du TP 1 répondent `401` sans jeton, avec
  l'en-tête `WWW-Authenticate: Bearer`. Le rôle est lu dans le jeton (signé), sans relire la base à
  chaque requête.
- **Pourquoi** : un JWT est **signé, pas chiffré** : n'importe qui le décode (voir
  `preuves/bloc2/etape2-connexion.txt`). On n'y met donc ni e-mail, ni téléphone, ni rien de sensible.
  HS256 : une seule API émet et vérifie les jetons, une clé symétrique suffit et reste simple. 15
  minutes : un jeton volé ne sert pas longtemps, et c'est la durée pendant laquelle un changement de
  rôle peut ne pas encore être pris en compte. `iss` et `aud` empêchent de réutiliser ici un jeton émis
  pour une autre application avec la même clé. Même réponse pour les deux échecs : sinon l'API dit à un
  attaquant quels e-mails ont un compte (cas 2 de la partie 1).
- **Ce qu'on a écarté, et pourquoi** : RS256 (paire de clés publique / privée, utile quand d'autres
  services doivent vérifier nos jetons sans pouvoir en émettre ; pas notre cas aujourd'hui). Un jeton
  de 24 h ou sans expiration. Un « refresh token » (meilleure expérience, mais une route et une table
  de plus ; on y passera quand l'appli mobile le demandera). Relire le rôle en base à chaque requête
  (plus réactif, mais une requête SQL de plus par appel). Sessions côté serveur avec cookie (l'API
  sert une appli mobile et un partenaire, pas seulement un navigateur).

## Étape 3 — Un jeton qu'on ne peut pas modifier

- **Ce qu'on a décidé** : la ligne `jwt.verify(jeton, clé, { algorithms: ['HS256'], issuer, audience })`
  (`src/auth.js`) **vérifie** le jeton : signature, algorithme, expiration, émetteur, audience. On ne
  lit jamais le contenu d'un jeton avant cette vérification. La liste `algorithms` ne contient **que**
  `HS256` : un jeton `"alg": "none"` (sans signature) ou signé autrement est refusé.
- **Pourquoi** : le contenu d'un JWT est du JSON en base64, modifiable à la main (jwt.io). Seule la
  signature prouve que c'est nous qui l'avons émis. `jwt.decode` (ou `JSON.parse(atob(...))`, cas 3)
  croit le jeton sur parole : un membre devient coach en changeant un mot. Nos trois attaques
  (rôle modifié, sans signature, autre clé) reçoivent `401 INVALID_TOKEN`, et le sabotage `jeton`
  (`verify` remplacé par `decode`) fait passer deux tests au rouge.
- **Ce qu'on a écarté, et pourquoi** : laisser la bibliothèque déduire l'algorithme depuis l'en-tête
  du jeton (c'est l'attaquant qui choisit l'en-tête). Écrire notre propre vérification de signature.

## Étape 4 — Chacun ses commandes

- **Ce qu'on a décidé** : l'identité vient **du jeton** (`req.auth.userId`), jamais de l'URL ni du
  corps. La liste d'un client est filtrée **dans la requête SQL** (`WHERE user_id = ?`) ; celle d'un
  livreur par `courier_id` ; l'admin voit tout. Le paramètre `userId` n'est lu que pour l'admin. La
  commande ou le profil d'un autre renvoie **404**, exactement comme une ressource inexistante. Payer
  la commande d'un autre : 404, rien n'est écrit. La propriété est vérifiée **avant** de rejouer une
  réponse d'idempotence, et les clés d'idempotence sont préfixées par l'id du client.
- **Pourquoi** : être connecté et avoir le droit sont deux questions différentes (cas 1 : le bulletin
  de Léa). 404 plutôt que 403 : un 403 confirme que la commande 4 812 existe, ce qui permet de compter
  les commandes de Miamzy ou de repérer celles d'une personne. Pour le client, le résultat est le même :
  il n'y a rien pour lui à cette adresse. Le préfixe des clés : sans lui, un client qui devinerait la
  clé d'un autre recevrait la réponse du paiement de l'autre.
- **Ce qu'on a écarté, et pourquoi** : 403 (fuite d'information, voir ci-dessus). Lire toutes les
  commandes puis filtrer en JavaScript (on retomberait dans l'étape 3 du TP 1). Garder `userId` dans
  le corps de la création de commande.

## Étape 5 — Des routes réservées

- **Ce qu'on a décidé** : `GET /v1/admin/orders` (admin) liste toutes les commandes. `PATCH
  /v1/orders/{id}` avec `{ "status": "delivered" }` : livreur assigné ou admin, client → 403.
  **Refus par défaut**, à trois niveaux : 1) après les quatre routes publiques, `app.use(requireAuth)` :
  toute route déclarée ensuite, même oubliée, exige un jeton valide (une adresse inconnue renvoie 401
  sans jeton) ; 2) chaque route protégée passe par `route(méthode, chemin, [rôles], …)`, qui **fait
  planter le démarrage** si la liste des rôles est vide ; 3) tout ce qui est sous `/v1/admin` passe
  par `allow('admin')`, même une route admin ajoutée sans règle.
- **Pourquoi** : la sécurité doit être dans l'API, pas dans le bouton (cas 5 : le code du front est
  téléchargé par tous). Avec un refus par défaut, l'oubli d'une règle ferme une route au lieu de
  l'ouvrir.
- **Ce qu'on a écarté, et pourquoi** : un `if (user.role !== 'admin')` copié dans chaque route (on
  finit par l'oublier). Masquer les routes admin dans le front.

## Étape 6 — Une connexion qu'on ne peut pas forcer

- **Ce qu'on a décidé** : on compte les échecs **par compte et par IP**. Par compte : **5 échecs**
  (en 15 min) bloquent le compte **15 minutes**, et pendant ce temps même le bon mot de passe reçoit
  `429 TOO_MANY_LOGIN_ATTEMPTS` + `Retry-After`. Les e-mails inexistants sont comptés aussi. Par IP :
  20 échecs en 15 min. Chaque échec est journalisé (`[auth] échec de connexion compte=cl***@miamzy.test
  ip=… échecs=3`) : e-mail masqué, **jamais** le mot de passe tenté. Un succès remet le compteur du
  compte à zéro.
- **Pourquoi** : la limite du TP 1 (120 requêtes / minute) laisse passer 172 800 essais par jour sur
  un compte : elle protège la base, pas les mots de passe. 5 essais suffisent à un humain qui s'est
  trompé. Par compte : on arrête l'attaque sur une victime, même si l'attaquant change d'IP. Par IP : on
  arrête celui qui essaie un mot de passe courant sur des milliers de comptes. Compter les e-mails
  inexistants : sinon le blocage révélerait quels comptes existent. Pas de mot de passe dans les
  journaux : c'est souvent le vrai mot de passe mal tapé, ou celui d'un autre site.
- **Ce qu'on a écarté, et pourquoi** : par IP seule (contournée avec quelques IP, et une école
  entière bloquée derrière une seule IP). Blocage définitif jusqu'à intervention du support (un
  attaquant pourrait bloquer n'importe quel client à volonté). CAPTCHA (pas de front ici). **Limite
  connue** : les compteurs sont en mémoire, comme au TP 1 ; avec 3 serveurs, ils iraient dans Redis.

## Étape 7 — Des champs et des valeurs vérifiés

- **Ce qu'on a décidé** : chaque route d'écriture a sa **liste blanche de champs**, et on ne recopie
  jamais `req.body` en base :
  - inscription : `email`, `password`, `firstName`, `lastName`, `phone` ;
  - modification du profil (`PATCH /v1/users/{id}`) : `firstName`, `lastName`, `phone`. `role`,
    `email`, `id`, `password_hash` sont **ignorés** ;
  - création de commande : `items[].dishId`, `items[].quantity` (entier de 1 à 50), `promoCode` ;
  - statut d'une commande : `status`, parmi `pending`, `paid`, `delivered` (sinon 422) ;
  - paiement : `method`, parmi `card`, `paypal`.

  Calculés **par le serveur**, jamais reçus du client : l'identité (jeton), les prix, la remise et le
  total (carte en base), le statut d'une nouvelle commande (`pending`), le rôle, les dates, les id.
- **Pourquoi** : la liste déroulante du front ne protège rien, la requête se fabrique à la main (cas
  6 : le tarif « agent » à 0 €). Deux listes côté serveur : celle des **champs** acceptés, celle des
  **valeurs** permises. Champs inconnus ignorés plutôt que refusés : une ancienne appli qui envoie un
  champ en trop continue de marcher, et rien de ce qu'elle envoie en trop n'a d'effet.
- **Ce qu'on a écarté, et pourquoi** : `UPDATE users SET … ` construit depuis les clés de `req.body`
  (cas 9). Une liste noire (« on retire `role` ») : on oublie le champ ajouté demain. Faire confiance
  au prix envoyé « pour aller plus vite ».

## Étape 8 — Une recherche sans injection

- **Ce qu'on a décidé** : `GET /v1/restaurants?q=piz`. La requête est préparée une fois,
  `SELECT id, name, city FROM restaurants WHERE name LIKE ? ESCAPE '\' ORDER BY name LIMIT ?`, et le
  texte reçu est passé en **paramètre**. On échappe aussi `%` et `_` pour qu'ils soient cherchés
  littéralement. 50 caractères au plus, 20 résultats au plus. Route publique : le catalogue est
  consultable avant de se connecter. Nous n'utilisons pas d'ORM : **toutes** les requêtes du projet
  sont des `db.prepare` avec des `?` (la preuve contient une recherche dans tout `src/`).
- **Pourquoi** : avec un paramètre, la base reçoit la requête et les données **séparément** : le
  texte tapé reste du texte, il ne devient jamais du SQL. `' OR '1'='1` cherche donc un restaurant qui
  s'appelle littéralement ainsi : 0 résultat.
- **Ce qu'on a écarté, et pourquoi** : concaténer `q` dans la requête (cas 7). « Nettoyer » `q` en
  retirant les apostrophes (on casse « L'Atelier », et on oublie toujours un caractère). Un ORM :
  il protège tant qu'on n'écrit pas de SQL brut, et il en faut souvent un peu ; le réflexe du
  paramètre reste nécessaire.

## Étape 9 — Aucun secret dans le code

- **Ce qu'on a décidé** : nos secrets sont `JWT_SECRET` (clé de signature) et `DEMO_PASSWORD`
  (comptes de démo). La base est un fichier SQLite local, **sans mot de passe** ; avec PostgreSQL,
  `DATABASE_URL` rejoindrait le même fichier. Ils vivent dans **`.env`**, ignoré par Git, chargé par
  `node --env-file-if-exists=.env`. `.env.example` (versionné) liste les variables **sans valeurs**.
  Un nouveau membre lance `npm run init-env`, qui génère **sur sa machine** une clé de 64 caractères
  aléatoires (`crypto.randomBytes(48)`, 384 bits) et un mot de passe de démo. L'API **refuse de
  démarrer** si la clé fait moins de 32 caractères. Les tests et les scripts de preuves génèrent leurs
  propres secrets à chaque lancement.
- **Pourquoi** : un dépôt peut devenir public, être cloné par un prestataire ou fuiter ; ce qui est
  dans le code (et dans l'historique Git) est public ce jour-là (cas 8). La clé de signature est le
  secret le plus important : avec elle, n'importe qui fabrique un jeton admin. Chaque environnement a
  sa propre clé : une fuite en développement ne touche pas la production. Si un secret avait déjà été
  poussé, on le **changerait** d'abord : le retirer du fichier ne le retire pas de l'historique.
- **Ce qu'on a écarté, et pourquoi** : une valeur par défaut dans le code (`JWT_SECRET ?? 'secret'`),
  qui finit toujours en production. Partager le `.env` par message ou dans le dépôt. Un gestionnaire de
  secrets (Vault, secrets du fournisseur cloud) : c'est ce qu'il faudra en production, pas utile pour
  un TP en local.

## Étape 10 — Un jeton partenaire en lecture seule

- **Ce qu'on a décidé** : l'admin émet un jeton (`POST /v1/admin/partner-tokens`) limité de trois
  façons : **à qui** (`sub: partner:<id>`), **à quoi** (`scope: ["orders:read"]` et `restaurantId`),
  **pour combien de temps** (30 jours). Le droit est vérifié à deux endroits : le **rôle** `partner`
  n'est autorisé que sur `GET /v1/restaurants/{id}/orders` (toute autre route → 403), et cette route
  vérifie le **scope** et que le restaurant demandé est celui du jeton (sinon `403 OUT_OF_SCOPE`). Les
  commandes renvoyées au partenaire n'ont **pas de `userId`**. Chaque jeton a une ligne dans
  `partner_tokens` (son `jti`) ; `DELETE /v1/admin/partner-tokens/{id}` le révoque, et il reçoit
  `401 TOKEN_REVOKED` dès la requête suivante.
- **Pourquoi** : une clé d'API qui donne accès à tout (cas 4 : NutriApp et les données de santé de
  12 000 adhérents) transforme la fuite d'un partenaire en fuite de toute la base. Une appli de
  statistiques n'a pas besoin de savoir **qui** a commandé (minimisation, RGPD). La liste des jetons
  en base permet de couper **un** partenaire sans changer la clé de signature, ce qui déconnecterait
  tous les clients.
- **Ce qu'on a écarté, et pourquoi** : une clé partagée unique pour tous les partenaires. Un jeton
  sans expiration. Révoquer en changeant `JWT_SECRET`. (Le flux OAuth 2 complet, où c'est le
  **client** qui donne son accord, est le bonus de l'étape 12.)

## Étape 11 — Les tests de sécurité

- **Ce qu'on a décidé** : `test/security.test.js` contient **12 tests** (dont 1 pour le bonus) qui rejouent chacun une
  attaque et vérifient le refus **et** l'absence de modification en base : inscription avec `role:
  admin` ; mot de passe lisible ; énumération des comptes ; routes sans jeton et jeton expiré ; jeton
  modifié, sans signature, autre clé ; IDOR (lire, payer la commande d'un autre) ; routes admin et
  changement de statut ; force brute (y compris le journal) ; assignation de masse (rôle, prix,
  quantité, statut) ; injection SQL ; jeton partenaire (périmètre et révocation) ; clé trop courte.
  Les 8 tests du TP 1 passent toujours, avec un jeton. `npm test` lance les 20. Les comptes et jetons
  sont créés par les tests eux-mêmes : base en mémoire, clé et mot de passe aléatoires à chaque
  lancement. `scripts/sabotage.sh` retire une protection (`jeton`, `idor`, `role`, `injection`,
  `bruteforce`, `pkce`) et montre le test qui passe au rouge.
- **Pourquoi** : un test de sécurité vérifie un **refus** ; vérifier seulement le code HTTP ne suffit
  pas (un 403 qui a quand même écrit en base est une faille). Le sabotage prouve que chaque test peut
  échouer.
- **Ce qu'on a écarté, et pourquoi** : des tests qui ne vérifient que le statut. Une base de test
  partagée avec le développement. Des secrets de test écrits en dur.

## Étape 12 — Bonus : l'écran d'autorisation

- **Ce qu'on a décidé** : le flux OAuth 2 « authorization code » avec **PKCE**, en trois pages /
  redirections :
  1. l'appli partenaire (NutriApp, enregistrée dans `oauth_clients` avec **une** adresse de retour)
     envoie le client sur `GET /oauth/authorize?client_id&redirect_uri&state&code_challenge` ;
  2. Miamzy affiche « NutriApp souhaite lire vos commandes : Refuser / Autoriser ». Le client saisit
     ses identifiants **sur la page de Miamzy** ; Autoriser redirige (303) vers l'adresse de retour
     avec un **code** à usage unique, valable 60 s, stocké haché ; Refuser redirige avec
     `error=access_denied` ;
  3. NutriApp échange le code (`POST /v1/oauth/token`) en envoyant son `code_verifier`, et reçoit un
     jeton `partner` limité à `orders:read` sur **les commandes de ce client**.

  Le client voit ses accords (`GET /v1/me/authorizations`) et en retire un
  (`DELETE /v1/me/authorizations/{id}`) : l'accord est marqué révoqué en base, et le jeton reçoit
  `401 TOKEN_REVOKED` dès la requête suivante. `scripts/nutriapp-demo.js` est une fausse appli
  partenaire pour voir le parcours dans un navigateur.
- **Pourquoi** : c'est le client qui décide, pas Miamzy ni le partenaire (cas 4 : personne n'avait
  donné son accord). Le partenaire ne voit **jamais** le mot de passe. Le jeton est limité **à qui**
  (ce client), **à quoi** (lire ses commandes) et **pour combien de temps**, et le client peut le
  couper seul. PKCE : NutriApp est une appli mobile, elle ne peut pas garder de secret ; un code
  intercepté (autre appli qui écoute l'adresse de retour) ne sert à rien sans le `code_verifier`.
  Adresse de retour exacte : sinon un lien piégé enverrait le code chez l'attaquant. La page refuse
  d'être affichée dans un cadre (`X-Frame-Options: DENY`, `frame-ancestors 'none'`), contre un site
  qui ferait cliquer « Autoriser » à l'insu du client. La connexion sur cette page a la même
  protection anti-force brute que `/login`.
- **Ce qu'on a écarté, et pourquoi** : donner au partenaire l'e-mail et le mot de passe du client
  (le partenaire pourrait tout faire, pour toujours). Le flux « implicite » (jeton directement dans
  l'URL de retour : il fuit dans l'historique et les journaux ; abandonné par OAuth 2.1). Un secret
  client pour NutriApp (impossible à cacher dans une appli mobile). Un serveur d'autorisation externe
  (Auth0, Keycloak…) : ce serait le bon choix en production, mais l'objectif ici est de comprendre le
  mécanisme. **Limites** : pas de jeton de rafraîchissement (le jeton dure 30 jours, révocable) ; la
  page demande le mot de passe à chaque fois (pas de session navigateur).

## Limites connues (bloc 2)

- Pas de « refresh token » : l'appli doit redemander le mot de passe toutes les 15 minutes.
- Le rôle est lu dans le jeton : un compte rétrogradé garde son ancien rôle jusqu'à 15 minutes.
- L'inscription répond `409` si l'e-mail existe déjà, ce qui révèle qu'un compte existe. La vraie
  correction est une vérification par e-mail (réponse identique dans les deux cas, message envoyé
  dans la boîte), impossible sans service d'envoi d'e-mails ici. La limite de débit freine
  l'énumération en attendant.
- Les compteurs (débit, échecs de connexion) sont en mémoire : sur plusieurs serveurs, il faut Redis.
- Pas d'attribution automatique d'un livreur à une commande payée : dans le jeu de données, les
  livreurs sont assignés par le seed.
