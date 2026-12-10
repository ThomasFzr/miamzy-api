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
