# Feature Spec : Connecteurs & Pare-feu de Confidentialité (`src/connectors` + `src/privacy`)

## 1. Contrat `PlatformConnector` (`src/connectors/contract.ts`)
Un connecteur est *déclaratif* et implémente :
* `id` / `label` — identifiant stable de source (`"nolio"`, `"trainheroic"`).
* `authSchema` — liste des champs d'authentification (`apiKey`, `password`,
  `text`) : elle génère le **formulaire dynamique** de l'écran
  `/connections` de l'UI Coach.
* `fieldManifest` — l'ensemble des champs produits et leur classification
  (cf. §3).
* `testConnection(creds)` — vérification sans side-effect lourd.
* `listAccounts(creds)` — comptes/athlètes visibles pour la liaison.
* `fetchWorkouts(creds, account, window)` — séances brutes (Zone 1).
* `fetchMetrics(creds, account, window)` — métriques brutes (Zone 1).

**Registre extensible** (`src/connectors/registry.ts`) : ajouter une source =
créer `src/connectors/<source>/connector.ts` et l'enregistrer — aucun autre
point d'entrée à modifier.

**Mode brouillon** (`HALEX_MOCK_CONNECTORS=true` ou `base_url = mock://…`) :
fixtures déterministes (graine = hash de l'identifiant du compte, voir
`src/connectors/mock.ts`), zéro réseau — développement et tests sans comptes.

---

## 2. Règles de Confidentialité par Défaut (Loi 25)
* `hard_blocked` (nom réel, e-mail, DOB, adresse, GPS lat/lng, tokens) :
  **inexportables structurellement** — le filtre les supprime même si une
  politique erronée indique `is_exposed = 1`, et
  `PolicyService.setExposure` les refuse à l'API.
* `sensitive_hidden_by_default` (commentaires libres, notes santé/douleur,
  poids, HRV/FC au repos/sommeil) : **`is_exposed = 0` par défaut** ; le
  coach peut les exposer uniquement après confirmation explicite
  (`acknowledged: true`), horodatée dans `acknowledged_at` (audit).
* `standard` : exposés par défaut (résumés de séances, RPE).
* `halex_get_metrics` ne retourne **que** les clés autorisées ; si aucune
  métrique n'est exposée : liste vide + note explicite « masquées par la
  politique de confidentialité ».

## 3. Parcours Opt-in (Modale d'Avertissement)
1. UI Coach : le passage `OFF → ON` d'un champ sensible ouvre une **modale
   obligatoire** (risique Loi 25 / données de santé) — clic de confirmation
   requis.
2. L'API `POST /api/v1/privacy` accepte `is_exposed = 1` **uniquement** avec
   `acknowledged = true` pour un champ `sensitive_hidden_by_default`
   (sinon `SensitiveFieldError` / réponse `requiresAcknowledgement`).
3. `PolicyService.setExposure` refuse toute exposition d'un `hard_blocked`.
4. Le registre conserve `acknowledged_at` (traçabilité).

## 4. Pare-feu (`src/privacy/filter.ts`) — Frontière Zone 1 → Zone 2
* **Tous** les payloads sortants (MCP, API REST, prévisualisation
  « Ce que voit l'IA ») passent par `PrivacyFilter`.
* Pseudonymisation : l'agent ne voit que `ATH-XXX` + pseudo ; un code
  inconnu renvoie une erreur sans révéler d'identité.
* Suppression systématique : `external_workout_id`, `external_id`,
  `external_name`, `rawAthleteLabel`, GPS, secrets.
* `summaryOnly` (défaut `true`) : le détail série par série est omis pour
  économiser le contexte LLM, même si `workouts.detail` est exposé.
* `workouts.comments` et `metrics.*` ne franchissent que si la politique
  effective (surcharge athlète → global) l'autorise.

## 5. Surface API Privée (Zone 1 — `127.0.0.1` uniquement)
* `GET/POST /api/v1/connections` — créer (chiffré) / lister les connexions
  (les credentials reviennent masqués `••••`).
* `POST /api/v1/connections/:id/test|sync` — tester la connexion /
  synchroniser.
* `GET /api/v1/connections/:id/accounts` — comptes **synchronisés** (IDs
  internes + libellé) pour la liaison.
* `GET/POST /api/v1/athletes` — référentiel privé (nom réel + `ATH-XXX` auto).
* `POST /api/v1/athletes/:id/links` — rattacher un compte synchronisé.
* `GET/POST /api/v1/privacy` — lire / changer la politique
  (`scope=global|athlete`).
* `GET /api/v1/preview` — prévisualisation exacte du payload anonymisé
  retourné par le MCP (même pare-feu).
