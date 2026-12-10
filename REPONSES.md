# Études de cas — Groupe : Les Idempotents (Thomas Foltzer)

> Pour chaque cas : où est le problème, le dégât concret (prix, sécurité, scalabilité), le principe
> du cours, puis notre correction.

---

## Cas 1 — Les routes de l'intranet

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| Les URL contiennent des verbes (`get`, `delete`, `update`) et un nommage incohérent (`getStudents`, `student`, `Notes_list`, `updateNote`), alors que c'est la **méthode HTTP** qui doit porter l'action. Une suppression passe par `POST` avec l'id en query, et une lecture (`GET`) peut supprimer (`delete=true`). | **Sécurité** : un `GET` qui supprime est déclenché sans le vouloir par un préchargement de lien du navigateur, un robot d'indexation, un aperçu de lien dans une messagerie, un `<img src="…">` piégé (CSRF) ou un rafraîchissement de page. Toutes les notes d'un élève peuvent disparaître sans que personne ait cliqué « supprimer ». Les caches et proxys peuvent aussi rejouer un `GET` librement. **Coût** : chaque développeur doit deviner l'URL (`/Notes_list` ou `/getNotes` ?), ce qui donne des bugs et du temps de support. Aucune route n'est devinable. | **Nommage des ressources** : noms au pluriel, minuscules, pas de verbe, et le verbe est la méthode HTTP. **Sémantique des méthodes** : `GET` est *sûr* (ne modifie rien) et idempotent ; `DELETE` sert à supprimer. |

**Notre correction**

| Avant | Après |
|---|---|
| `GET /getStudents` | `GET /v1/students` |
| `POST /student/delete?id=4` | `DELETE /v1/students/4` |
| `GET /Notes_list` | `GET /v1/grades` (ou `GET /v1/students/{id}/grades` si les notes sont toujours lues par élève) |
| `POST /updateNote` | `PATCH /v1/grades/{gradeId}` (modification partielle) ou `PUT` (remplacement complet) |
| `GET /getStudentNotes?student=4&delete=true` | Lecture : `GET /v1/students/4/grades`. Suppression : `DELETE /v1/students/4/grades` (ou `DELETE /v1/grades/{gradeId}`), jamais dans un `GET`. |

**Le danger caché de la dernière ligne** : c'est un **GET qui a un effet de bord destructeur**. Un `GET`
doit pouvoir être appelé 1 000 fois sans rien changer : les navigateurs le préchargent, les robots le
suivent, les caches le rejouent, et un lien dans un mail ou une balise image suffit à le déclencher
(CSRF). Le paramètre `delete=true` transforme une lecture anodine en suppression silencieuse, sans
confirmation et sans trace d'une intention.

---

## Cas 2 — Le siège F7

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| L'API répond **`200 OK`** alors que la réservation a échoué. L'erreur est cachée dans le corps (`ok: false`) avec un code opaque `E42`. L'app ne regarde que le code HTTP et affiche « Réservation confirmée ». | **Prix et image** : deux spectateurs arrivent avec un billet pour le siège F7. Il faut un remboursement, un geste commercial, une dispute en salle et des appels au support. Les outils de supervision comptent ces échecs comme des succès (200), donc personne ne voit le problème. Un cache peut même mémoriser cette réponse « réussie ». Chaque client (web, iOS, Android) doit savoir que 200 ne veut pas dire succès : le bug se répète partout. | **Codes d'erreur HTTP honnêtes** : le code HTTP dit ce qui s'est passé (2xx réussi, 4xx faute ou conflit côté client, 5xx faute serveur). **Messages d'erreur utiles** : un code stable et documenté, plus un message qui dit quoi faire. |

**Notre correction**

```http
HTTP/1.1 409 Conflict
Content-Type: application/json

{
  "error": {
    "code": "SEAT_ALREADY_BOOKED",
    "message": "Le siège F7 vient d'être réservé par quelqu'un d'autre. Choisissez un autre siège.",
    "details": [{ "field": "seat", "issue": "indisponible" }],
    "suggestedSeats": ["F6", "F8", "G7"]
  }
}
```

`409 Conflict` : la requête est valide, mais elle entre en conflit avec l'état actuel de la ressource
(le siège est déjà pris). Côté serveur, une contrainte `UNIQUE (screening_id, seat)` garantit
qu'une seule des deux requêtes simultanées peut gagner.

**Que voulait dire E42, et qui est censé le savoir ?** Probablement « siège déjà réservé », mais
**personne ne peut le savoir sans lire le code du back-end**. Seul le développeur back-end connaît
la table des codes. Le développeur front, le support et le client ne la connaissent pas. Un code
d'erreur doit être lisible (`SEAT_ALREADY_BOOKED`), documenté dans le contrat et accompagné d'un
message compréhensible par un humain.

---

## Cas 3 — La page d'accueil qui met 9 secondes

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| `GET /v1/products` fait un `SELECT *` **sans limite** et renvoie les 80 000 produits, alors que l'écran n'en affiche que 12. | **Scalabilité** : le temps de réponse grandit avec le catalogue (40 produits → 80 000, 9 s). Pendant que la base lit 80 000 lignes, elle mobilise ses connexions, sa mémoire et son disque, et les autres visiteurs attendent ou prennent des timeouts. **Prix** : plusieurs Mo de bande passante par visite, payés par le serveur et par le forfait mobile du client. **Ventes** : au-delà de 3 s de chargement, une grande partie des visiteurs part. | **Pagination** : une liste renvoie toujours une page bornée, avec une taille par défaut et une taille maximale imposées par le serveur. La limite est appliquée **dans la requête SQL**. |

**Notre correction**

Requête du front :

```http
GET /v1/products?page=1&pageSize=12
```

Réponse de l'API :

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "data": [ { "id": 80000, "name": "…", "priceCents": 1990, "currency": "EUR", "thumbnailUrl": "…" }, … 12 éléments ],
  "pagination": { "page": 1, "pageSize": 12, "totalItems": 80000, "totalPages": 6667 },
  "links": { "next": "/v1/products?page=2&pageSize=12", "prev": null }
}
```

SQL : `SELECT id, name, price_cents, thumbnail_url FROM products ORDER BY id DESC LIMIT 12 OFFSET 0`.
On ne sélectionne que les colonnes utiles à la liste.

**Le front demande 500 000 produits d'un coup ?** L'API **plafonne** : elle applique un maximum
(par exemple 100), renvoie 100 éléments et l'indique dans `pagination.pageSize`. On peut aussi
refuser avec un `422` explicite. Dans les deux cas, la base ne lit jamais plus de 100 lignes. La
limite est décidée par le serveur, jamais par le client. Sinon, n'importe qui peut écrouler la base
avec un seul paramètre.

---

## Cas 4 — Trois dons de 20 euros

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| `POST /v1/donations` n'est **pas idempotent** : chaque envoi crée un don et débite la carte. Quand le réseau coupe, l'app réessaie automatiquement, et le serveur ne peut pas reconnaître que c'est la même intention. En plus, le don est enregistré **avant** le débit, sans transaction. | **Prix** : Léa est débitée de 60 € au lieu de 20 €. Il faut des remboursements, payer des frais bancaires sur chaque transaction et de rétrofacturation, traiter des appels au support, et l'association perd la confiance de sa donatrice. À l'échelle d'une campagne avec beaucoup de mobiles en 4G, cela fait des centaines de doublons. La comptabilité est fausse, car trois dons sont enregistrés pour un seul. | **Idempotence** : une opération rejouée doit produire le même effet qu'une seule exécution. `POST` n'est pas idempotent par nature, il faut le rendre idempotent avec une **clé d'idempotence**. |

**Notre correction, étape par étape**

1. **L'app**, au moment du clic, génère une clé unique pour **cette intention de don**
   (UUID v4) et l'envoie dans l'en-tête `Idempotency-Key: 3f1c…`. Si elle réessaie (timeout,
   coupure), elle renvoie **la même clé**.
2. **Le serveur, au premier envoi** : il cherche la clé en base et ne la trouve pas. Dans **une
   transaction**, il débite la carte (en transmettant la clé au prestataire de paiement), enregistre
   le don, puis mémorise la clé avec la réponse (`201` et son corps), pour 24 h. Il répond `201`.
   Une contrainte `UNIQUE` sur la clé empêche deux envois simultanés de passer tous les deux.
3. **Le serveur, au deuxième envoi** (même clé) : il trouve la clé. Il **ne débite pas** et
   **renvoie exactement la même réponse** `201` qu'au premier envoi. L'app, qui avait perdu la
   première réponse, reçoit enfin la confirmation. Si la même clé arrive avec un montant différent,
   le serveur répond `422`.
4. Pas de clé : `400`, avec un message qui demande d'envoyer une `Idempotency-Key`.

**L'ordre des deux opérations** : le don est inséré, **puis** la carte est débitée. Si le débit
échoue (carte refusée, plafond, prestataire en panne), le don reste enregistré **sans avoir été
payé**. L'association affiche un don fantôme, envoie un reçu fiscal pour de l'argent jamais reçu, et
sa comptabilité est fausse. Il faut une transaction : soit les deux réussissent, soit aucun n'est
enregistré. On peut aussi créer le don au statut `pending` et ne le passer en `paid` qu'après la
confirmation du débit.

---

## Cas 5 — La fiche du conducteur

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| `GET /v1/drivers/12` renvoie **toute la ligne de la base** : téléphone, adresse du domicile, IBAN, hash du mot de passe, numéro de permis. Le passager n'a besoin que du prénom et de la note. | **Sécurité** : n'importe quel passager, ou n'importe qui en parcourant les id de 1 à 100 000, récupère l'adresse du domicile (harcèlement, cambriolage pendant un trajet), l'IBAN (fraude au prélèvement), le hash du mot de passe (cassable hors ligne) et le permis (usurpation d'identité). **Prix** : c'est une fuite de données personnelles au sens du RGPD, avec une notification à la CNIL obligatoire et une amende possible jusqu'à 4 % du chiffre d'affaires. | **Données exposées** : l'API ne renvoie que ce dont le client a besoin, définie par une **liste blanche** de champs. La base de données n'est pas le contrat. |

**Notre correction**

| Visible par tous | Visible par le conducteur lui-même | Ne sort jamais de l'API |
|---|---|---|
| `id`, `firstName`, `rating` | `phone`, `homeAddress`, `iban`, `licenseNumber` (éventuellement masqués : `FR76 •••• 1234`) | `passwordHash` |

`GET /v1/drivers/12` (passager) renvoie `{ "id": 12, "firstName": "Karim", "rating": 4.8 }`.
`GET /v1/me` (conducteur authentifié) renvoie en plus ses propres coordonnées.

**« Ce n'est pas grave, le front ne les affiche pas. »** C'est faux. Ce qui sort de l'API est
public : il suffit d'ouvrir l'onglet Réseau du navigateur, un proxy comme Charles ou mitmproxy sur
le téléphone, ou d'appeler l'API directement avec curl. Le front n'est pas une barrière de sécurité,
puisque l'attaquant ne passe pas par lui. Et il vaut mieux **lister ce qui est autorisé** que retirer
ce qui est interdit : le jour où quelqu'un ajoute une colonne `idCardScan` à la table, une liste
noire la laisse fuiter, alors qu'une liste blanche ne la laisse pas sortir.

---

## Cas 6 — La facture de mars

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| (1) Aucune **limite de débit** : une API ouverte, sans inscription, sur laquelle un client peut envoyer une requête par seconde et par visiteur. (2) Aucun **cache** : chaque appel interroge le fournisseur payant, alors que la réponse est la même pour tout le monde pendant de longues minutes. | **Prix** : facture ×40. Par exemple, 10 000 visiteurs simultanés × 1 requête par seconde × 0,002 € = 20 € par seconde, soit 72 000 € par heure, pour une API gratuite. **Scalabilité** : le partenaire consomme toute la capacité, l'API ralentit ou tombe pour les autres utilisateurs, et le fournisseur peut couper l'accès. | **Limitation de débit** (rate limiting) par client identifié. Et, hors des 9 règles : **mise en cache** des réponses coûteuses qui changent peu. |

**Notre correction**

- **Qui est compté** : chaque client par une **clé d'API** gratuite (inscription en 1 minute), à
  défaut l'IP. Le partenaire a sa propre clé et peut demander une offre supérieure.
- **La limite** : par exemple 60 requêtes par minute par clé, et 1 000 par jour sans clé (par IP).
  Le chiffre part de l'usage normal : un site météo affiche une prévision par page vue.
- **La réponse au-delà** : `429 Too Many Requests`, en-tête `Retry-After: 30`, en-têtes
  `RateLimit-Limit / Remaining / Reset`, et un corps d'erreur clair (« Limite de 60 requêtes par
  minute atteinte, réessayez dans 30 s. Besoin de plus ? Demandez une offre partenaire. »). La
  vérification a lieu **avant** l'appel au fournisseur.

**Limiter par IP alors qu'une école de 800 élèves partage une IP publique** : les 800 élèves
consomment le même compteur. Avec 60 requêtes par minute, les premiers élèves épuisent la limite et
les 790 autres prennent des `429` toute la journée. On bloque des utilisateurs légitimes à cause de
l'infrastructure réseau. Il faut donc compter par clé ou par utilisateur. L'IP reste un plafond de
dernier recours, large.

**La météo de Lyon change-t-elle toutes les secondes ?** Non. Une prévision est mise à jour toutes
les 15 à 60 minutes. Il faut **mettre en cache** la réponse du fournisseur par ville (par exemple
10 min, stockée en mémoire ou dans Redis) et envoyer `Cache-Control: public, max-age=600` au client.
On paie alors 1 appel par ville toutes les 10 min, au lieu d'un appel par visiteur et par seconde.
La facture devient indépendante du trafic : même le partenaire et sa boucle ne coûtent plus rien de
plus. Le cache règle le **coût**, la limite règle l'**abus** : il faut les deux.

---

## Cas 7 — La mise à jour du 3 mars

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| Des changements **cassants** (renommage, suppression, paramètre devenu obligatoire) ont été déployés **dans la v1**, alors que 200 000 apps déjà installées dépendent de son format actuel et ne seront pas toutes mises à jour. | **Prix** : 4 000 appels au support le lendemain (≈ 5 € l'appel, soit 20 000 €), des virements bloqués, des clients qui voient un solde vide ou faux, des avis 1 étoile, une perte de clients et un risque réglementaire pour une banque. On ne peut pas forcer 200 000 personnes à mettre à jour l'app dans la journée, et une validation par Apple ou Google prend des jours. | **Versionnage** : on n'introduit jamais de changement cassant dans une version publiée. On ajoute sans casser, et sinon on crée une nouvelle version, on garde l'ancienne et on annonce une date de fin. |

**Notre correction — cassant ou pas ?** (en pensant à une app installée il y a 6 mois)

| Changement | Cassant ? | Pourquoi |
|---|---|---|
| Ajout de `currency` | **Non** | L'ancienne app ignore les champs qu'elle ne connaît pas. |
| `balance` renommé `availableBalance` | **Oui** | L'ancienne app lit `balance`, trouve `undefined` et affiche un solde vide, ou plante. |
| Suppression de `iban` | **Oui** | L'écran RIB et le partage d'IBAN de l'ancienne app sont vides. « Peu utilisé » ne veut pas dire « pas utilisé ». |
| Nouveau paramètre `reason` obligatoire | **Oui** | L'ancienne app ne l'envoie pas : tous ses virements sont refusés. |
| Nouvelle route `/cards` | **Non** | Personne ne l'appelait avant, elle ne change rien pour l'ancienne app. |

**Plan de mise à jour réécrit**

- **Dans la v1 (non cassant, déployable tout de suite)** : ajout de `currency`, ajout de
  `availableBalance` **à côté de** `balance` (les deux renvoyés), `iban` conservé, `reason`
  **optionnel** (valeur par défaut `"non précisé"` si absent), nouvelle route `/cards`.
- **Dans une v2** (`/v2/…`) : la forme cible, avec `balance` retiré, `reason` obligatoire et `iban`
  retiré ou déplacé.
- **Ce que devient la v1** : elle reste en service. Elle est marquée dépréciée (en-têtes
  `Deprecation` et `Sunset` avec une date, au moins 6 à 12 mois plus tard), son usage est suivi par
  version d'app, les utilisateurs sont prévenus par un message dans l'app et une mise à jour forcée
  au-dessous d'une version minimale, et elle n'est coupée que lorsque le trafic est devenu
  négligeable.

**Le même résultat que la ligne 2 sans rien casser** : on **ajoute** `availableBalance` et on
**garde** `balance` avec la même valeur, en documentant `balance` comme déprécié. Les nouvelles apps
lisent `availableBalance`, les anciennes continuent de lire `balance`. On ne retire `balance` qu'en
v2.

---

## Cas 8 — La conversation

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| Aucun **contrat d'interface** écrit : le format de la réponse a été décrit oralement (« `{price, date}` en gros »), puis modifié sans prévenir le front. L'unité du prix (centimes) et le format de la date (timestamp Unix en secondes) ne sont dits nulle part. | **Prix** : 3 semaines de développement front sur un format faux, puis du temps pour débugger et refaire. En production, un prix affiché 100 fois trop haut (2490 € au lieu de 24,90 €) fait fuir les clients ou entraîne des litiges, et « Invalid Date » s'affiche sur tous les écrans. Le changement du lundi n'a été communiqué qu'à Karim, qui ne travaille pas sur ce front. | **Contrat d'API (OpenAPI)** écrit et partagé **avant** le code. Il est la référence unique, il fixe les noms, les types, les unités et les formats, et chaque changement y est versionné. |

**Notre correction — le document du premier jour** : un **contrat OpenAPI** (`openapi.yaml`)
versionné dans Git, relu par Sarah et Tom avant toute ligne de code. Pour cette route, il contient :

```yaml
/v1/orders/{orderId}:
  get:
    responses:
      '200':
        content:
          application/json:
            schema:
              type: object
              required: [id, amountCents, currency, createdAt]
              properties:
                id:          { type: integer }
                amountCents: { type: integer, description: "Montant TTC en centimes d'euro (2490 = 24,90 €)" }
                currency:    { type: string, enum: [EUR] }
                createdAt:   { type: string, format: date-time, example: "2026-11-20T10:15:00Z", description: "ISO 8601, UTC" }
      '404': { description: "ORDER_NOT_FOUND", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
```

Avec des exemples de réponse, les erreurs possibles, et une règle : toute modification passe par
une pull request sur ce fichier, relue par le front. On peut aussi générer un mock du contrat
(Prism), qui permet au front d'avancer sans attendre le back.

**Les malentendus de la conversation** :
1. **Le nom du champ** : `price` annoncé, `amount_cents` livré.
2. **L'unité du prix** : euros supposés par le front, centimes envoyés par le back (2490 affiché « 2490 € »).
3. **Le nom de la date** : `date` annoncé, `created` livré.
4. **Le format de la date** : texte lisible supposé, timestamp Unix envoyé. En plus, en **secondes**, alors que `new Date()` en JavaScript attend des **millisecondes**, d'où « Invalid Date » ou une date en 1970.
5. **« En gros »** : la réponse était donnée comme approximative, et personne ne l'a précisée par écrit.
6. **Un changement non annoncé** : le champ a changé « depuis lundi » sans version ni annonce.
7. **Le mauvais destinataire** : Karim a été prévenu, pas Sarah, qui consomme la route.
8. **Le style de nommage** : `snake_case` côté back et `camelCase` attendu côté front, sans convention écrite.
9. **Le fuseau horaire** : non précisé (UTC ou heure de Paris ?).

---

## Cas 9 — Le test qui dit toujours oui

| Où est le problème ? | Quel dégât ? (prix, sécurité, scalabilité) | Quel principe du cours ? |
|---|---|---|
| Le test ne vérifie **que le code HTTP 200**, jamais le **montant calculé**. Une route qui répond 200 avec un total faux le fait passer. Le test ne peut pas échouer sur le bug qui compte. | **Prix** : une remise appliquée deux fois (19 % au lieu de 10 %), soit 4,50 € perdus sur chaque panier de 50 € avec le code, pendant **deux mois**. Par exemple, 300 commandes par jour avec le code font environ 81 000 € de marge perdue. Et le test vert a donné une fausse confiance : personne n'a cherché. | **Tests automatisés utiles** : un test vérifie une **valeur métier** (le total, l'état en base), pas seulement que la route répond. Un test qui ne peut pas échouer ne sert à rien, et un sabotage volontaire le prouve. |

**Notre correction**

```js
test('BIENVENUE10 applique 10 % une seule fois', async () => {
  const cart = await createCart([{ productId: 1, unitPriceCents: 5000, quantity: 1 }]); // 50,00 €
  const res = await api.post(`/v1/carts/${cart.id}/checkout`, { promoCode: 'BIENVENUE10' });

  assert.equal(res.status, 200);
  assert.equal(res.body.subtotalCents, 5000);
  assert.equal(res.body.discountCents, 500);   // 10 % de 50 €
  assert.equal(res.body.totalCents, 4500);     // 45,00 € et pas 40,50 €

  const order = await db.orders.findById(res.body.orderId);
  assert.equal(order.total_cents, 4500);       // ce qui est réellement facturé
});
```

Vérification : on réintroduit le bug (la remise appliquée deux fois), et le test passe au rouge.

**Deux autres cas à tester sur cette route** :
- **Code invalide ou expiré** : erreur `422` avec un code explicite, et le total reste **inchangé** (5000).
- **Sans code promo** : le total est égal au sous-total (non-régression pour les clients sans code).
- Autres pistes : un checkout rejoué deux fois (idempotence : une seule commande), un panier vide (`422`), un code promo à usage unique utilisé deux fois.

---

## Cas 10 — Sept lignes, combien de problèmes ?

```js
app.get('/getUserOrders', async (req, res) => {
  const user = await db.users.findById(req.query.id);
  const orders = await db.orders.find({ userId: user.id });
  res.status(200).json({ user: user, orders: orders });
});
```

**1. Les problèmes et leur principe**

| # | Problème | Principe |
|---|---|---|
| 1 | `user` est renvoyé **entier** : email, téléphone, hash du mot de passe, adresse… | Données exposées (liste blanche) |
| 2 | **Aucune vérification d'accès** : on change `?id=` et on lit les commandes et le profil de n'importe qui (IDOR, la faille n°1 de l'OWASP API Top 10). | Sécurité (bloc 2) et données exposées |
| 3 | **Aucune pagination** : un client fidèle avec 3 000 commandes reçoit les 3 000 d'un coup, et la base les lit toutes. | Pagination |
| 4 | Utilisateur inexistant : `user` vaut `null`, puis `user.id` lève une `TypeError`, ce qui donne une **500** (ou une requête qui ne répond jamais) au lieu d'une **404**. | Codes d'erreur honnêtes |
| 5 | `req.query.id` **non validé** : un id vide, `abc` ou un tableau (`?id[]=1`) arrive directement à la base. Il n'y a pas de `400`, et selon le pilote cela ouvre la porte à des injections NoSQL. | Codes d'erreur et validation des entrées |
| 6 | URL avec un **verbe** (`/getUserOrders`), en camelCase, avec un id en query au lieu du chemin. | Nommage des ressources |
| 7 | **Pas de version** dans l'URL : la route ne pourra pas évoluer sans casser les clients. | Versionnage |
| 8 | Aucune **limite de débit** : on peut parcourir les id de 1 à 1 000 000 et aspirer toute la base clients. | Limitation de débit |
| 9 | Aucun **try/catch** ni gestionnaire d'erreurs : sur Express 4, une exception dans une fonction `async` laisse la requête pendante (rejet de promesse non géré). | Codes d'erreur |
| 10 | La réponse mélange deux ressources (`user` et `orders`) : c'est un couplage, et le profil entier part avec chaque liste de commandes. | Nommage des ressources et données exposées |

**2. Si l'id demandé n'existe pas, ligne par ligne** (`GET /getUserOrders?id=999999`) :
1. La route est appelée, `req.query.id` vaut `"999999"` (une chaîne).
2. `db.users.findById("999999")` ne trouve rien et renvoie `null`.
3. `user.id` lève `TypeError: Cannot read properties of null (reading 'id')`, et `db.orders.find`
   n'est jamais appelé.
4. L'exception sort de la fonction `async` sous forme de promesse rejetée. Sous Express 4, rien ne
   l'intercepte : **la requête n'obtient jamais de réponse** et le client attend jusqu'au timeout,
   avec un avertissement `UnhandledPromiseRejection` dans les logs (sur les versions récentes de
   Node, le processus peut même s'arrêter et faire tomber l'API pour tout le monde). Sous
   Express 5, l'erreur remonte au gestionnaire par défaut : **500** avec une page HTML, qui peut
   contenir la stack trace en dev.
5. Le client reçoit donc « erreur serveur » ou rien du tout, au lieu de « cet utilisateur n'existe
   pas » (404). Un attaquant apprend en plus la structure interne du code.

**3. Classement, du plus grave au moins grave**
1. **Fuite des données personnelles** (#1) **et accès sans contrôle** (#2) : combinées, elles
   donnent une fuite massive de données personnelles, accessible à n'importe qui avec une boucle.
   C'est irréversible (on ne « récupère » pas une fuite), illégal au regard du RGPD et coûteux en
   amende comme en image.
2. **Absence de limite de débit** (#8) : c'est elle qui transforme la faille en aspiration de toute
   la base en quelques minutes.
3. **Absence de pagination** (#3) : ce n'est pas une fuite, mais un risque de panne. Les meilleurs
   clients ont les pages les plus lentes, et quelques appels peuvent saturer la base.
4. **Le crash sur un id inexistant** (#4, #9) et **l'absence de validation** (#5) : des 500 et des
   requêtes pendantes, une supervision faussée, un risque de crash du processus et un vecteur
   d'injection.
5. **Le nommage et l'absence de version** (#6, #7, #10) : aucun dégât immédiat, mais une dette qui
   rend chaque évolution future cassante et coûteuse.

On met en tête ce qui est **irréversible et touche des personnes**, ensuite ce qui fait **tomber le
service**, et en dernier ce qui gêne **l'évolution**.

**4. La route réécrite**

```js
// GET /v1/users/{userId}/orders?page=1&pageSize=20
app.get('/v1/users/:userId/orders', rateLimit({ limit: 120, windowMs: 60_000 }), async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId < 1) {
    return sendError(res, 400, 'INVALID_ID', "L'id utilisateur doit être un entier positif.");
  }
  // Contrôle d'accès (bloc 2) : on ne lit que ses propres commandes.
  if (req.auth.userId !== userId) {
    return sendError(res, 403, 'FORBIDDEN', "Vous ne pouvez consulter que vos propres commandes.");
  }
  const user = await db.users.findById(userId, { projection: { _id: 1 } });
  if (!user) return sendError(res, 404, 'USER_NOT_FOUND', `Aucun utilisateur avec l'id ${userId}.`);

  const pageSize = Math.min(Number(req.query.pageSize) || 20, 100);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const [orders, total] = await Promise.all([
    db.orders.find({ userId }).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize),
    db.orders.countDocuments({ userId }),
  ]);

  res.status(200).json({
    data: orders.map(o => ({ id: o.id, status: o.status, totalCents: o.totalCents, currency: 'EUR', createdAt: o.createdAt })),
    pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) },
  });
});
// + un gestionnaire d'erreurs global qui renvoie { error: { code: 'INTERNAL_ERROR', message } } en 500, sans stack trace.
// Le profil se lit séparément : GET /v1/users/{userId}, avec une liste blanche de champs.
```
