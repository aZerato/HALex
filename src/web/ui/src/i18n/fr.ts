/**
 * Chaînes d'interface — FRANÇAIS (langue de référence).
 *
 * Toutes les chaînes affichées de l'UI Coach vivent ICI (fichiers de
 * ressources), pas dans les vues : clés plates `domaine.item` +
 * interpolation `{param}`. `en.ts` est typé `Record<TKey, string>` :
 * une clé manquante en EN fait throw au typecheck (parité EN/FR).
 *
 * Hors périmètre : les messages SERVEUR (erreurs API/MCP) restent en
 * français — ce ne sont pas des chaînes d'UI. Les pages PUBLIQUES sans
 * session (`/garmin-link/<code>`, `/garmin-revoke/<code>`) ont leur
 * PROPRE i18n EN/FR — `src/public-i18n.ts` (auto-détection `Accept-Language`
 * + option sur la page persistée `halex-ui-lang`, la MÊME clé que l'UI
 * coach : une langue par navigateur).
 */
const fr = {
  // ——— Commun ———
  "common.cancel": "Annuler",
  "common.close": "Fermer",
  "common.delete": "Supprimer",
  "common.copy": "Copier le lien",
  "common.copied": "Copié",
  "common.error": "Erreur : {message}",
  "common.opFailed": "Opération impossible.",
  "common.lastCheck": "Dernière vérification : {when}",
  "common.neverChecked": "Jamais vérifié",
  "common.verifying": "Vérification…",
  "common.username": "Identifiant",
  "common.role": "Rôle",
  "common.once": "une seule fois",
  "common.notedClose": "J'ai noté — fermer",
  "common.maskedAria": "masqué",

  // ——— Coquille (App / en-tête / pied) ———
  "app.pageTitle": "HALex — Sas de confidentialité",
  "app.pageDescription":
    "Agrégation multi-plateformes, pseudonymisation ATH-XXX, pare-feu de confidentialité et exposition MCP anonymisée.",
  "app.tagline": "Sas de confidentialité · Agrégation multi-plateformes",
  "app.checking": "Vérification de la session…",
  "app.roleAdmin": "Provisionne les coachs",
  "app.roleCoach": "Protégé les données des athlètes",
  "app.connected": "Connecté : {username}",
  "app.connectedAdmin": "Connecté : {username} · administration",
  "app.logout": "Déconnexion",
  "app.github": "Github",
  "app.mockTitle": "Instance brouillon (sandbox) active — HALEX_MOCK_DB_PATH",
  "app.mockBody":
    "Connexions, comptes, fiches et données lues/écrites de cette session vont dans l'instance brouillon, jamais dans l'instance réelle. Ré-initialiser le brouillon : ",
  "app.mockBody2": " (base remise à zè, fixtures re-semés au redémarrage).",

  // ——— Navigation ———
  "nav.connections": "Connexions par plateforme",
  "nav.athletes": "Référentiel des athlètes",
  "nav.privacy": "Gouvernance & confidentialité",
  "nav.security": "Ma sécurité",
  "nav.admin": "Administration",

  // ——— Langue (sélecteur) ———
  "lang.label": "Langue",
  "lang.auto": "Auto (navigateur)",
  "lang.en": "English",
  "lang.fr": "Français",

  // ——— Login ———
  "login.tagline": "Sas de confidentialité",
  "login.intro":
    "Authentification requise : interface de confidentialité (athlètes, connexions plateformes, pare-feu).",
  "login.password": "Mot de passe",
  "login.totp": "Code MFA (TOTP)",
  "login.failed": "Connexion impossible.",
  "login.submit": "Se connecter",

  // ——— Client API ———
  "api.error": "Erreur {status}",

  // ——— Écran 1 : Connexions ———
  "conn.sectionSubtitle": "Identifiants chiffrés",
  "conn.draft": "Brouillon",
  "conn.draftTitle": "Clé d'activation Fake : aucune requête réseau ne sort de HALex",
  "conn.garminMock":
    "Brouillon : la connexion se saisit aussi sur la fiche (pré-rempli `mock://garmin` — aucun réseau).",
  "conn.garminReal":
    "La connexion Garmin se crée sur la fiche de l'athlète — 1 mode par athlète (clé API ou SSO).",
  "conn.openAthletes": "Ouvrir les fiches athlètes",
  "conn.mockNote":
    "Fake API / en mémoire : zéro réseau, état éphémère (perdu au redémarrage). Aucune connexion réelle.",
  "conn.realNote": "Les identifiants ne seront jamais réaffichés.",
  "conn.draftActive": "Brouillon actif",
  "conn.draftActivate": "Activer le brouillon",
  "conn.addConn": "Ajouter une connexion",
  "conn.configure": "Configurer la connexion",
  "conn.heading": "Connexion {label}",
  "conn.hintEncrypted": "Chiffré, jamais réaffiché",
  "conn.qcSendCode": "Envoyer le code (e-mail QuickCoach)",
  "conn.qcCodeSending": "Envoi du code…",
  "conn.qcSendCodeHint":
    "HALex envoie le code à usage unique à l'e-mail du compte QuickCoach — collez-le ensuite dans le champ « Code », puis Enregistrer.",
  "conn.qcCodeSent":
    "Code envoyé — vérifiez la boîte mail du compte (y compris le spam). Collez-le, puis Enregistrer.",
  "conn.labelField": "Libellé",
  "conn.saving": "Enregistrement…",
  "conn.save": "Enregistrer (chiffré)",
  "conn.createdOne": "Créée — 1 compte découvert",
  "conn.createdMany": "Créée — {n} comptes découverts",
  "conn.createdFail": "Créée — échec de vérification : {error}",
  "conn.createdUnknown": "erreur inconnue",
  "conn.maskedTitle": "Credentials masquées (AES-256-GCM)",
  "conn.none": "Aucune connexion enregistrée.",
  "conn.noneHint": "Choisissez une source à gauche.",
  "conn.delTitle": "Supprimer la connexion",
  "conn.delBody": "Supprimer {label} ({source}) ?",
  "conn.delWarn":
    "Les comptes découverts depuis cette connexion (et leurs liaisons ATH-XXX) seront également supprimés de la base locale.",
  "conn.delConfirm": "Confirmer la suppression",

  // ——— Écran 2 : Athlètes ———
  "ath.sectionSubtitle": "Pseudonymisation ATH-XXX + liaison multi-comptes",
  "ath.available": "Comptes découverts dans les plateformes — non liés",
  "ath.verifyNow": "Vérifier maintenant",
  "ath.noneAvailable":
    "Aucun compte non lié. Vérifiez une plateforme pour découvrir les personnes à rattacher.",
  "ath.linking": "liaison…",
  "ath.checkOk": "Compte OK",
  "ath.checkAbsent": "Compte absent",
  "ath.checkRevoked": "Révoqué",
  "ath.checkNone": "Non vérifié",
  "ath.checkRevokedNote":
    "Révocation auto-service : le refresh_token est éliminé de HALex, plus aucune donnée ne transite.",
  "ath.delConnTitle1":
    "Supprimer cette connexion Garmin (identifiants chiffrés + compte + liaison purgés de HALex — aucune écriture plateforme)",
  "ath.delConnTitle2":
    "Supprimer la connexion Garmin de cette fiche (identifiants chiffrés + compte + liaison purgés de HALex — aucune écriture plateforme)",
  "ath.privacyBtn": "Confidentialité",
  "ath.privacyBtnTitle": "Ouvrir « Gouvernance & confidentialité » sur la surcharge de cette fiche",
  "ath.noAccounts": "Aucun compte lié",
  "ath.unlinkTitle":
    "Délier ce compte de {code} (action locale : la source sort de l'aperçu et des lectures MCP de cet athlète, aucune écriture plateforme)",
  "ath.unlink": "Délier",
  "ath.linkBtn": "Lier…",
  "ath.garminKey": "Garmin · clé API",
  "ath.garminKeyTitle":
    "Créer la connexion Garmin (clé API de l'athlète, lecture seule) et lier le compte unique à cette fiche, en une étape",
  "ath.garminSso": "Garmin · SSO (e-mail + mdp)",
  "ath.garminSsoTitle":
    "Créer la connexion Garmin (e-mail + mot de passe de l'athlète, lecture + écriture) et lier le compte à cette fiche, en une étape",
  "ath.garminInvite": "Garmin SSO — lien temporaire",
  "ath.garminInviteTitle":
    "Générer un lien temporaire à usage unique (30 min) : l'athlète l'ouvre SANS session et y saisit SON e-mail + mot de passe Garmin. HALex ne conserve que le jeton de session (chiffré) — ni mot de passe ni e-mail.",
  "ath.filterStatus": "Statut",
  "ath.all": "Tous",
  "ath.linked": "Liés",
  "ath.unlinked": "Non liés",
  "ath.filterSource": "Plateforme",
  "ath.allSources": "Toutes",
  "ath.filterCount": "Nb de plateformes",
  "ath.newBlank": "Nouvelle fiche vide",
  "ath.noMatch": "Aucun athlète ne correspond aux filtres.",
  "ath.linkTitle": "Lier {name} — {source}",
  "ath.linkBody": "Rattache ce compte de plateforme à un identifiant opaque.",
  "ath.linkBodyLead": "La provenance",
  "ath.linkBodyEm": " ({source})",
  "ath.linkBodyTail": " est conservée sur chaque séance.",
  "ath.targetField": "Fiche cible",
  "ath.choose": "— Choisir —",
  "ath.newFromAccount": "+ Nouvel athlète (créé à partir de ce compte)…",
  "ath.targetEmpty": "Cette fiche n'a aucun compte lié pour l'instant.",
  "ath.targetHas": "Cette fiche a déjà : {sources}.",
  "ath.targetSame": "Le compte découvert sera ajouté à la même source.",
  "ath.targetFirst": "Le compte découvert sera la 1ʳᵉ source de ce type sur la fiche.",
  "ath.realNameField": "Nom réel (UI privée uniquement)",
  "ath.realNameHint": "Pré-rempli d'office depuis la plateforme — modifiable.",
  "ath.aliasField": "Pseudo IA",
  "ath.aliasHint":
    "Auto-rempli : initiales du nom réel + mot-code — modifiable, unique dans le référentiel.",
  "ath.aliasEx": "ex. jpc_faucon",
  "ath.linkSubmit": "Lier le compte",
  "ath.delTitle": "Supprimer la fiche",
  "ath.delBody": "Supprimer la fiche {alias} ({code}) ?",
  "ath.delWarn1": "Suppression",
  "ath.localOnly": "locale HALex uniquement",
  "ath.delWarn2":
    " : la fiche et ses liaisons de comptes sont retirées de la base. Les données Nolio / TrainHeroic ne sont ",
  "ath.not": "PAS",
  "ath.delWarn3": " touchées (aucune suppression côté plateforme).",
  "ath.unlinkModalTitle": "Délier le compte",
  "ath.unlinkBody": "Délier {name} ({source}) de la fiche {code} ?",
  "ath.unlinkWarn1": "Action",
  "ath.unlinkWarn2":
    " : cette source sort immédiatement de l'aperçu « Ce que voit l'IA » et des lectures MCP de cet athlète. Aucune donnée n'est écrite sur la plateforme ; le compte réapparaît dans la liste « non liés » et reste rattachable.",
  "ath.delConnTitle": "Supprimer la connexion Garmin",
  "ath.delConnBody": "Supprimer la connexion {label} ?",
  "ath.delConnWarn1": "Les identifiants chiffrés, le compte et la liaison de la fiche sont",
  "ath.delConnWarnEm": " purgés de HALex",
  "ath.delConnWarn2":
    " — aucune écriture plateforme. Pour re-suivre cette personne, il faudra ressaisir la connexion sur sa fiche.",
  "ath.delConnBtn": "Supprimer la connexion",
  "ath.newBlankBody1": "Crée une fiche pseudonymisée",
  "ath.noAccount": "sans aucun compte lié",
  "ath.newBlankBody2": " — pour rattacher les comptes (Nolio / TrainHeroic / Garmin) plus tard.",
  "ath.realNameEx": "ex. Jean Dupont",
  "ath.newBlankAliasHint": "Unique dans le référentiel — jamais de PII pour l'IA.",
  "ath.aliasEx2": "ex. jd_faucon",
  "ath.createBlank": "Créer la fiche",
  "ath.garminModalKey": "Clé Garmin — {alias}",
  "ath.garminModalSso": "SSO Garmin — {alias}",
  "ath.garminKeyBody1": "La clé API Garmin (Personal API) est fournie",
  "ath.byAthlete": " par l'athlète",
  "ath.garminKeyBody2": " — jamais d'identifiant ni de mot de passe Garmin.",
  "ath.garminKeyBody3": "1 clé = 1 compte · lecture seule · révocable à tout moment.",
  "ath.garminSsoBody1": "E-mail + mot de passe Garmin",
  "ath.ofAthlete": " de l'athlète",
  "ath.garminSsoBody2":
    " (mode SSO, lecture + écriture) — tenus en mémoire le temps de la vérification, puis JETÉS : seul le refresh_token persiste (chiffré), comme le mode lien temporaire.",
  "ath.garminSsoBody3": "1 mode par athlète : clé API et SSO sont mutuellement exclusifs.",
  "ath.loadingKey": "chargement — vérification d'office + échange de token",
  "ath.loadingSso": "chargement — login SSO + échange de tokens (quelques secondes, flux non officiel)",
  "ath.keyField": "Clé API",
  "ath.keyHint": "Chiffrée au repos (AES-256-GCM), jamais réaffichée",
  "ath.emailField": "E-mail Garmin",
  "ath.emailHint": "Jeté après la vérification (mémoire uniquement)",
  "ath.passField": "Mot de passe Garmin",
  "ath.passHint":
    "Jeté après la vérification (mémoire uniquement) — seul le refresh_token persiste, chiffré",
  "ath.creating": "Création + liaison…",
  "ath.createLink": "Créer + lier à {code}",
  "ath.garminLabel": "Garmin — {alias}",
  "ath.inviteTitle": "Garmin SSO — lien temporaire · {alias}",
  "ath.inviteBody1": "Envoyez ce lien à l'athlète : il l'ouvre (sans session HALex) et y saisit ",
  "ath.their": "SON",
  "ath.inviteBody2":
    " e-mail + mot de passe Garmin. Après la connexion, HALex ne conserve que le jeton de session (chiffré) — ni mot de passe ni e-mail.",
  "ath.generating": "Génération du lien…",
  "ath.inviteField": "Lien temporaire (usage unique · 30 min)",
  "ath.inviteNote":
    "Le lien est consommé à la 1ʳᵉ connexion et expire au bout de 30 min. L'athlète n'a besoin d'aucun compte HALex.",
  "ath.checkConn": "Vérifier la connexion",
  "ath.inviteWaiting": "L'athlète ne s'est pas encore connecté sur le lien.",
  "ath.copyFailed": "Copie impossible — sélectionnez l'URL manuellement.",

  // ——— Révocation auto-service (Garmin SSO) ———
  "ath.revoke": "Révoquer…",
  "ath.revokeBtnTitle":
    "Générer le lien de révocation (auto-service) : l'athlète l'ouvre sans session et révoque l'accès à SON compte Garmin (refresh_token jeté au repos, compte ROUGE, plus rien ne transite)",
  "ath.revokeTitle": "Garmin — lien de révocation · {alias}",
  "ath.revokeBody1":
    "Envoyez ce lien à l'athlète : il l'ouvre (sans session HALex) et révoque l'accès à ",
  "ath.revokeBody2": " compte Garmin. Effet : le ",
  "ath.revokeToken": "refresh_token",
  "ath.revokeBody3": " est éliminé de HALex, le compte passe ",
  "ath.revokeRed": "ROUGE",
  "ath.revokeBody4": " dans l'UI et plus aucune donnée ne transite.",
  "ath.revokeField": "Lien de révocation",
  "ath.revokeNote":
    "1 lien par connexion vivante : le régénérer remplace l'ancien (l'ancien est mort). L'athlète n'a besoin d'aucun compte HALex.",
  "ath.errNameAlias": "Nom réel et pseudo requis pour créer l'athlète.",
  "ath.errAliasTaken": "Ce pseudo IA est déjà utilisé par une autre fiche du référentiel.",
  "ath.errNoTarget": "Sélectionnez un athlète (ou créez-en un nouveau).",
  "ath.errNoConn":
    "Aucune connexion enregistrée : activez un brouillon (ou créez une connexion) depuis l'écran Connexions.",
  "ath.errSync": "Vérification {source} : {error}",
  "ath.errSyncFail": "échec",
  "ath.errRefused": "Connexion refusée : {error}",
  "ath.errRefusedDefault": "vérification échouée",
  "ath.errNoAccount": "Aucun compte découvert.",
  "ath.errBlank": "Nom réel et pseudo requis pour créer la fiche.",

  // ——— Plans QuickCoach : listing + suppression (écriture destructive) ———
  "ath.qcPlansBtn": "Plans",
  "ath.qcPlansBtnTitle":
    "Lister les plans QuickCoach du client et en supprimer un (la validation se fait au titre exact)",
  "ath.qcPlansTitle": "Plans QuickCoach · {alias}",
  "ath.qcPlansLoading": "Chargement des plans du client…",
  "ath.qcPlansBody":
    "Les plans du client tels que vus dans l'app QuickCoach. La suppression d'un plan est définitive et ne se défait pas.",
  "ath.qcPlansEmpty": "Aucun plan.",
  "ath.qcPlanDelete": "Supprimer",
  "ath.qcPlanDeleteTitle": "Supprimer le plan « {title} »",
  "ath.qcPlanDeleteBody":
    "Cette opération supprime définitivement le plan « {title} » du client QuickCoach. Elle ne peut pas être annulée.",
  "ath.qcPlanDeleteHint":
    "Le titre saisi doit être IDENTIQUE au titre du plan — au moindre écart (ou faute de frappe), RIEN n'est supprimé.",
  "ath.qcPlanDeleteField": "Tapez le titre exact du plan pour confirmer",

  // ——— Écran 3 : Gouvernance & confidentialité ———
  "priv.catWorkouts": "Séances",
  "priv.catMetrics": "Biométrie / Readiness",
  "priv.catComments": "Commentaires & Santé",
  "priv.sectionTitle": "Gouvernance des données & confidentialité",
  "priv.sectionSubtitle": "Par plateforme · Par athlète",
  "priv.global": "Politique globale",
  "priv.perAthlete": "Surcharge par athlète",
  "priv.noKey": "aucune clé",
  "priv.activeKey": "1 clé active",
  "priv.activeKeys": "{n} clés actives",
  "priv.hiddenDefault": "Masqué par défaut",
  "priv.hardBlocked": "Bloqué structurellement",
  "priv.scopeAthlete": " · surcharge",
  "priv.scopeGlobal": " · global",
  "priv.exposed": "EXPOSÉ",
  "priv.masked": "MASQUÉ",
  "priv.toggleAria": "Exposer {field} ({source})",
  "priv.previewTitle": "Ce que voit l'IA",
  "priv.previewFor": "Payload anonymisé exact retourné par le serveur MCP pour {code}",
  "priv.previewEmpty": "Sélectionnez un athlète (onglet surcharge) pour la prévisualisation.",
  "priv.previewLoading": "Chargement des données…",
  "priv.previewShowMore": "Afficher plus ({n} de plus)",
  "priv.warnTitle": "Avertissement — champ sensible",
  "priv.warnBody1": "Vous allez exposer le champ ",
  "priv.warnBodyEm": "{field} — {source}",
  "priv.warnBody2": "({label}) à l'agent IA / MCP.",
  "priv.warnDefaultRisk":
    "Ce champ peut contenir des données de santé ou d'identité. Sa divulgation à un LLM (y compris local) engage la responsabilité du coach (Loi 25 (Québec), RGPD, secret professionnel, …).",
  "priv.warnAudit": "Le passage à ON sera horodaté dans le registre (audit).",
  "priv.warnConfirm": "J'ai lu — exposer le champ",
  "priv.warnCancel": "Annuler (reste masqué)",
  "priv.rejected": "Refus du pare-feu.",
  "priv.empty": "(vide)",

  // ——— Ma sécurité ———
  "sec.sectionSubtitle": "compte, MFA, clé MCP",
  "sec.mfaLabel": "MFA (TOTP)",
  "sec.mfaRequired": "Requise",
  "sec.mfaNone": "Non configurée",
  "sec.mcpKeyLabel": "Clé MCP",
  "sec.mcpActive": "Active",
  "sec.mcpSince": " — obtenue le {date}",
  "sec.mcpNone": "Aucune",
  "sec.mfaTitle": "Authentification multi-facteurs (TOTP)",
  "sec.mfaBody1":
    "Le login exige alors le code à 6 chiffres en plus du mot de passe (appli de type OTPAuth / 1Password). Le secret est affiché ",
  "sec.mfaBody2": " après génération.",
  "sec.mfaReenroll": "Ré-enregistrer le MFA",
  "sec.mfaEnable": "Activer le MFA",
  "sec.mcpTitle": "Clé MCP (API / agent IA)",
  "sec.mcpBody":
    "Bearer du MCP Streamable HTTP — elle IDENTIFIE ce compte : la clé de A ne voit que les ATH-XXX de A. La réinitialisation tue immédiatement l'ancienne clé.",
  "sec.mcpReset": "Réinitialiser la clé MCP",
  "sec.passTitle": "Changer le mot de passe",
  "sec.passCurrent": "Actuel",
  "sec.passNext": "Nouveau (8+)",
  "sec.passConfirm": "Confirmation",
  "sec.passBtn": "Changer le mot de passe",
  "sec.passDone": "Mot de passe mis à jour.",
  "sec.passMismatch": "Le nouveau mot de passe et sa confirmation ne correspondent pas.",
  "sec.mfaSecretTitle": "Secret MFA — affiché une seule fois",
  "sec.mcpSecretTitle": "Nouvelle clé MCP — affichée une seule fois",
  "sec.mfaSecretBody":
    "Enregistrez ce secret (ou scannez l'URI) dans votre gestionnaire de mots de passe MAINTENANT : il ne sera jamais re-affiché. Puis confirmez avec votre premier code.",
  "sec.mcpSecretBody":
    "Copiez cette clé MAINTENANT : elle ne sera jamais re-affichée. Configurez votre agent IA (MCP) avec elle — l'ancienne clé est immédiatement morte.",
  "sec.totpUriLabel": "URI d'enrôlement",
  "sec.roleAdmin": "Administration",
  "sec.roleCoach": "Coach",

  // ——— Administration ———
  "admin.sectionSubtitle": "comptes coach — jamais leurs données",
  "admin.createTitle": "Créer un compte coach",
  "admin.createBody1": "La clé MCP Bearer et le secret TOTP sont générés et affichés",
  "admin.createBody2": " — à transmettre hors bande (jamais par l'UI, jamais re-chargeables).",
  "admin.displayName": "Nom d'affichage",
  "admin.passwordField": "Mot de passe (8+)",
  "admin.mfaRequiredField": "MFA (TOTP) requis",
  "admin.mfaYes": "Oui (recommandé)",
  "admin.mfaNo": "Non",
  "admin.createBtn": "Créer le compte",
  "admin.loading": "Chargement des comptes…",
  "admin.active": "actif",
  "admin.inactive": "désactivé",
  "admin.roleAdmin": "admin",
  "admin.roleCoach": "coach",
  "admin.mfaLabel": "MFA",
  "admin.mfaOn": "requis",
  "admin.mfaOff": "aucun",
  "admin.mcpLabel": "Clé MCP",
  "admin.keyOn": "posée",
  "admin.keyOff": "aucune",
  "admin.loadLabel": "Charge",
  "admin.loadValue": "{a} athlète{sA} · {c} connexion{sC}",
  "admin.resetTotp": "Réinitialiser le TOTP",
  "admin.resetPass": "Réinitialiser le mdp",
  "admin.activate": "Activer",
  "admin.deactivate": "Désactiver",
  "admin.removeConfirm":
    "Supprimer le compte « {username} » et TOUTES ses données (athlètes, connexions, politiques) ?",
  "admin.resetPassPrompt": "Nouveau mot de passe pour « {username} » (8 caractères minimum) : ",
  "admin.createdTitle": "Compte créé — secrets affichés une seule fois",
  "admin.keyTitle": "Nouvelle clé MCP — affichée une seule fois",
  "admin.totpTitle": "Secret TOTP — affiché une seule fois",
  "admin.createdBody": "Transmettez ces secrets HORS BANDE (jamais par l'UI) : ",
  "admin.keyBody": "Ancienne clé immédiatement morte. Nouvelle clé du compte « {username} » : ",
  "admin.totpBody": "Secret TOTP du compte « {username} » : ",
  "admin.rowKey": "Clé MCP (Bearer)",
  "admin.rowTotp": "Secret TOTP",
  "admin.rowUri": "URI TOTP",
};

export default fr;
export type TKey = keyof typeof fr;
