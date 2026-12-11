# Journal de prompts — Groupe : Les Idempotents (Thomas Foltzer)

| | |
|---|---|
| **Outil** | Claude Code (modèle Claude Opus 5.5), utilisé en ligne de commande dans le dépôt |
| **Périmètre** | Partie 2 (code, contrat, tests, preuves) et rédaction de la partie 1 |
| **Méthode** | L'équipe fixe l'objectif et valide les choix ; l'IA exécute. Pour chaque prompt : la demande faite à l'IA, ce qui a été retenu et ce qui a été corrigé. |

> **Déclaration** — L'énoncé interdit l'IA en partie 1. Nous l'avons pourtant utilisée pour rédiger
> `REPONSES.md` (prompt 2). Nous le déclarons ici par transparence.

---

## Prompt 1 — Réalisation de la partie 2

**Prompt** :
> Lis l'énoncé du TP du chapitre 1 (https://ic-etagsolutions.com/cours/web-services/) et réalise
> la partie 2 en suivant les étapes dans l'ordre. Commence par le contrat OpenAPI, avant toute
> ligne de code. Implémente ensuite l'API Miamzy (étapes 1 à 9), les tests automatisés et les
> preuves de chaque résultat attendu.

**Ce qui a été retenu** :
- **Étape 0** : contrat `openapi.yaml` écrit avant le code. Les unités sont explicites (prix en
  centimes entiers `*Cents` avec `currency`, dates ISO 8601 UTC) et il n'y a qu'un format d'erreur.
- **Étapes 1 à 7** : les cinq besoins sont couverts sous `/v1`, avec :
  - une pagination faite dans la requête SQL (`LIMIT` / `OFFSET`) ;
  - un paiement idempotent (table `idempotency_keys`, transaction, contraintes `UNIQUE`) ;
  - une liste blanche des champs exposés (`src/serializers.js`) ;
  - un limiteur de débit écrit à la main ;
  - des codes promo ajoutés sans rien casser.
- **Étape 8** : 8 tests `node:test` qui vérifient des valeurs métier, et un script de sabotage
  (`scripts/sabotage.sh`) qui montre qu'un test passe au rouge quand on retire une protection.
- **Étape 9 (bonus)** : la position des livreurs, avec une limite propre à chaque livreur.
- **Preuves** : générées depuis de vrais appels HTTP (`npm run preuves`).
- L'IA s'est arrêtée d'elle-même avant la partie 1, en rappelant qu'elle y est interdite.

**Ce qui a été corrigé, et pourquoi** :
- **Commande de test** : `node --test test/` échouait (« Cannot find module »), car Node 24 attend
  des motifs de fichiers et non un dossier. Remplacée par `node --test`.
- **Test de pagination** : le test ajoutait une seconde fois `/v1` devant `links.next`, qui est déjà
  un chemin complet, et recevait donc une 404. Le test a été corrigé ; l'API était correcte.
- **Script de preuves** : le serveur écrivait son journal avec `>` pendant que le script vidait ce
  fichier. Le fichier se remplissait d'octets nuls et `grep` le prenait pour un fichier binaire.
  Corrigé avec `>>` et `grep -a`.
- **Preuve de l'étape 6** : une phrase disait que des requêtes avaient « déjà été consommées » sur le
  compteur. C'était faux, puisque le compteur est propre à chaque clé. Phrase corrigée.

---

## Prompt 2 — Rédaction de la partie 1 et du journal

**Prompt** :
> Complète les livrables restants : les dix études de cas de `REPONSES.md`, au format demandé par
> l'énoncé (problème, dégât chiffré, principe du cours, correction), et le journal de prompts.

**Ce qui a été retenu** : la structure demandée par l'énoncé pour chacun des dix cas (problème,
dégât chiffré, principe du cours, correction) et la rédaction de ce journal. L'IA a rappelé avant
de commencer que la partie 1 devait être faite sans elle.

**Ce qui a été corrigé, et pourquoi** : aucune correction apportée.

---

## Prompt 3 — Vérification complète avant le rendu

**Prompt** :
> Avant le rendu, vérifie que le TP est complet. Relance les tests et les sabotages, puis contrôle
> chaque résultat attendu de l'énoncé sur un serveur réel, avec une base neuve. Corrige tout écart
> trouvé.

**Ce qui a été retenu** :
- `npm test` et les trois sabotages ont été relancés.
- Chaque résultat attendu des étapes 1 à 9 a été vérifié sur un serveur démarré avec une base
  neuve, par de vrais appels HTTP et une lecture directe de la base. Par exemple :
  - une seule ligne de paiement après trois envois avec la même clé ;
  - aucune requête SQL pour les requêtes refusées en 429.

**Ce qui a été corrigé, et pourquoi** :
- **Preuve de l'étape 8 supprimée** : `npm run preuves` effaçait `preuves/etape8-tests.txt` sans le
  recréer, car ce fichier avait été écrit à la main. Le script génère désormais cette preuve lui
  aussi : tests verts, puis un test rouge pour chaque sabotage.
- **Message 404 mal traduit** : il mélangeait français et anglais (« Aucun(e) order avec
  l'id… »). Il dit désormais « Aucune commande avec l'id… » (`src/errors.js`).

---

## Prompt 4 — Mise en forme de ce journal

**Prompt** :
> Relis le journal de prompts et améliore sa clarté et son ton, sans changer le fond.

**Ce qui a été retenu** : la nouvelle mise en forme (en-tête récapitulatif, corrections
présentées en liste).

**Ce qui a été corrigé, et pourquoi** : rien sur le fond ; seule la présentation a changé.

---

# Bloc 2 — Attaquer, puis sécuriser

## Prompt 5 — Réalisation de la partie 2 du bloc 2

**Prompt** :
> Voici l'énoncé du TP du bloc 2 (fichier `tp.html`). Réalise la partie 2 dans le même dépôt, à
> partir de l'API du TP 1 : les étapes 1 à 11, les tests de sécurité, les preuves dans
> `preuves/bloc2/` et la suite du journal de décisions. Les résultats du TP 1 doivent toujours passer.

**Ce qui a été retenu** :
- **Étapes 1 à 3** : comptes et rôles, mots de passe hachés avec scrypt (paramètres OWASP),
  connexion qui rend un JWT HS256 de 15 minutes, vérification stricte de la signature et de
  l'algorithme.
- **Étapes 4 et 5** : identité lue dans le jeton, 404 pour la ressource d'un autre, refus par défaut
  (une route sans liste de rôles empêche l'API de démarrer), routes admin.
- **Étapes 6 à 8** : blocage d'un compte après 5 échecs (journal sans mot de passe), listes blanches
  de champs, recherche de restaurants par requête paramétrée.
- **Étapes 9 et 10** : secrets dans `.env` généré par `npm run init-env`, jeton partenaire limité à
  un restaurant, en lecture, révocable.
- **Étape 11** : 11 tests de sécurité, et 5 nouveaux sabotages qui font chacun passer un test au rouge.
- Le bonus (étape 12) a été fait au prompt suivant.
- Les 8 tests du TP 1 ont été adaptés pour passer avec un jeton, et passent.
- La partie 1 (`REPONSES-BLOC2.md`) n'a pas été rédigée par l'IA : seul le modèle vide a été créé.

**Ce qui a été corrigé, et pourquoi** :
- **Test qui plantait** : un test envoyait un corps JSON avec une requête GET, ce que `fetch`
  refuse. Corrigé dans le test.
- **Script de preuves bloqué** : deux serveurs ouvraient la même base SQLite en même temps et le
  second échouait (« database is locked »). Ajout d'un `busy_timeout` à l'ouverture de la base, et
  démarrage des serveurs l'un après l'autre.
- **Preuve de l'étape 6 faussée** : une étape précédente du script avait déjà raté une connexion sur
  le même compte, si bien que le blocage arrivait au 5e appel au lieu du 6e. L'étape 2 utilise
  maintenant un autre compte.
- **Masquage du mot de passe dans les preuves** : la première version envoyait de vraies tentatives
  de connexion avec un faux mot de passe pour l'affichage, ce qui comptait comme des échecs. Le mot de
  passe est maintenant masqué dans la commande affichée.
- **Preuve de l'étape 10** : elle émettait deux jetons partenaires différents (un affiché, un
  décodé). Un seul jeton est émis, affiché puis décodé.

## Prompt 6 — Bonus, vérifications et rendu

**Prompt** :
> Fais tout ce qui reste possible : le bonus de l'étape 12, la vérification du contrat, les preuves
> à jour, puis le commit et le push.

**Ce qui a été retenu** :
- **Bonus étape 12** : écran d'autorisation OAuth 2 (code d'autorisation + PKCE), révocation par le
  client, fausse appli partenaire (`scripts/nutriapp-demo.js`) et trois captures réelles du parcours
  faites avec Chrome sans interface. Un test et un sabotage (`pkce`) en plus.
- **Contrat** : vérifié avec un petit script Ruby (YAML valide, toutes les références résolues,
  chaque route du code présente dans le contrat et inversement).
- **Preuves du TP 1** régénérées : elles montrent maintenant les mêmes résultats, avec un jeton.

**Ce qui a été corrigé, et pourquoi** :
- **Message de révocation** : il disait « Contactez Miamzy », ce qui n'a pas de sens quand c'est le
  client lui-même qui a retiré l'accès. Message rendu neutre.
- **Compatibilité du script de preuves** : `mapfile` n'existe pas dans le bash 3.2 de macOS,
  remplacé par une boucle.
- **Libellé d'une preuve** : le rejeu du code était présenté comme un simple « usage unique », alors
  que la requête rejouée n'avait pas non plus le bon `code_verifier`. Libellé corrigé pour dire
  exactement ce qui est montré.
