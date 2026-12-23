/**
 * Langue des pages PUBLIQUES (lien temporaire Garmin `/garmin-link/<code>`
 * et révocation `/garmin-revoke/<code>`) — EN / FR.
 *
 * Ces pages sont standalone (pas de React, pas de session) :
 *  - le SERVEUR détecte la langue dans l'en-tête `Accept-Language` de la
 *    requête (règle identique à l'UI coach — `src/web/ui/src/i18n` : un tag
 *    commençant par `fr` → français, tout le reste → anglais) et rend la
 *    page dans cette langue (le `<html lang>` est correct AVANT le JS) ;
 *  - la page porte une **option** : sélecteur Auto / English / Français en
 *    bas de page, persistée dans `halex-ui-lang` — **la MÊME clé que l'UI
 *    coach** : une langue par navigateur (le choix public se reflète dans
 *    l'UI coach du même navigateur, et vice versa).
 *
 * Hors périmètre : les réponses SERVEUR des POST publics (messages d'erreur
 * / de succès) restent en français — ce ne sont pas des chaînes de page.
 */

export type PublicLang = "en" | "fr";

/** Détection depuis l'en-tête `Accept-Language` : préfixe `fr` → `fr`, sinon `en`. */
export function detectPublicLang(acceptLanguage: string | undefined): PublicLang {
  const first = (acceptLanguage ?? "")
    .split(",")
    .map((part) => (part.split(";")[0] ?? "").trim())
    .find((tag) => tag.length > 0) ?? "";
  return first.toLowerCase().startsWith("fr") ? "fr" : "en";
}

/** Échappement HTML du pseudo `ATH-XXX` (les pages l'injectent en `<strong>`). */
export function escapePublicHtml(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface PublicPageStrings {
  "common.langLabel": string;
  "common.langAuto": string;
  "common.retry": string;
  "common.network": string;
  "link.title": string;
  "link.sub": string;
  "link.active": string;
  "link.invalid": string;
  "link.expired": string;
  "link.consumed": string;
  "link.locked": string;
  "link.newLink": string;
  "link.email": string;
  "link.password": string;
  "link.connect": string;
  "link.connecting": string;
  "link.connected": string;
  "link.failed": string;
  "link.revokeNote": string;
  "revoke.title": string;
  "revoke.alreadySub": string;
  "revoke.alreadyBody": string;
  "revoke.pendingSub": string;
  "revoke.pendingBody": string;
  "revoke.btn": string;
  "revoke.revoking": string;
  "revoke.invalid": string;
  "revoke.done": string;
  "revoke.failed": string;
}

export const PUBLIC_PAGE_STRINGS: Record<PublicLang, PublicPageStrings> = {
  fr: {
    "common.langLabel": "Langue",
    "common.langAuto": "Auto (navigateur)",
    "common.retry": "Réessayer",
    "common.network": "Réseau indisponible — réessayez.",
    "link.title": "Connexion Garmin — HALex",
    "link.sub": "Cette page rattache le compte Garmin à la fiche <strong>{alias}</strong>.",
    "link.active":
      "Saisissez votre e-mail et votre mot de passe Garmin ci-dessous. Après la connexion, HALex ne conserve que le jeton de session (chiffré) — ni mot de passe ni e-mail. Vous pourrez révoquer l'accès à votre compte Garmin à tout moment.",
    "link.invalid": "Ce lien est invalide.",
    "link.expired": "Ce lien a expiré.",
    "link.consumed": "Ce lien a déjà été utilisé.",
    "link.locked": "Ce lien est verrouillé (trop de tentatives).",
    "link.newLink": "Demandez à votre coach un nouveau lien.",
    "link.email": "E-mail Garmin",
    "link.password": "Mot de passe Garmin",
    "link.connect": "Connecter mon compte Garmin",
    "link.connecting": "Connexion en cours…",
    "link.connected": "Connecté — vous pouvez fermer cette page.",
    "link.failed": "Échec de la connexion.",
    "link.revokeNote":
      "Lien de révocation (auto-service) — gardez-le pour révoquer l'accès à votre compte Garmin à tout moment, sans repasser par votre coach :",
    "revoke.title": "Révocation Garmin — HALex",
    "revoke.alreadySub": "Cette page porte sur votre compte Garmin (rattaché à la fiche <strong>{alias}</strong>).",
    "revoke.alreadyBody":
      "<strong>L'accès a déjà été révoqué.</strong> La <strong>refresh_token</strong> est éliminée de HALex et plus aucune donnée ne transite. <strong>Pour la tuer aussi côté Garmin</strong> (en cas de fuite), changez votre mot de passe Garmin.",
    "revoke.pendingSub": "Cette page révoque l'accès HALex à votre compte Garmin (rattaché à la fiche <strong>{alias}</strong>).",
    "revoke.pendingBody":
      "Après révocation : la <strong>refresh_token</strong> est éliminée de HALex et plus aucune donnée ne transite. <strong>Pour la tuer aussi côté Garmin</strong> (en cas de fuite), changez votre mot de passe Garmin.",
    "revoke.btn": "Révoquer l'accès à mon compte Garmin",
    "revoke.revoking": "Révocation en cours…",
    "revoke.invalid": "Ce lien de révocation est invalide. Si vous venez de révoquer, l'accès est déjà coupé.",
    "revoke.done": "L'accès a été révoqué.",
    "revoke.failed": "La révocation a échoué.",
  },
  en: {
    "common.langLabel": "Language",
    "common.langAuto": "Auto (browser)",
    "common.retry": "Retry",
    "common.network": "Network unavailable — retry.",
    "link.title": "Garmin connection — HALex",
    "link.sub": "This page attaches the Garmin account to the record <strong>{alias}</strong>.",
    "link.active":
      "Enter your Garmin e-mail and password below. After the connection, HALex keeps only the session token (encrypted) — no password, no e-mail. You can revoke access to your Garmin account at any time.",
    "link.invalid": "This link is invalid.",
    "link.expired": "This link has expired.",
    "link.consumed": "This link has already been used.",
    "link.locked": "This link is locked (too many attempts).",
    "link.newLink": "Ask your coach for a new link.",
    "link.email": "Garmin e-mail",
    "link.password": "Garmin password",
    "link.connect": "Connect my Garmin account",
    "link.connecting": "Connecting…",
    "link.connected": "Connected — you can close this page.",
    "link.failed": "Connection failed.",
    "link.revokeNote":
      "Self-service revocation link — keep it to revoke access to your Garmin account at any time, without going through your coach again:",
    "revoke.title": "Garmin revocation — HALex",
    "revoke.alreadySub": "This page concerns your Garmin account (attached to the record <strong>{alias}</strong>).",
    "revoke.alreadyBody":
      "<strong>The access has already been revoked.</strong> The <strong>refresh_token</strong> is removed from HALex and no data transits anymore. <strong>To kill it on the Garmin side too</strong> (in case of a leak), change your Garmin password.",
    "revoke.pendingSub": "This page revokes HALex's access to your Garmin account (attached to the record <strong>{alias}</strong>).",
    "revoke.pendingBody":
      "After revocation: the <strong>refresh_token</strong> is removed from HALex and no data transits anymore. <strong>To kill it on the Garmin side too</strong> (in case of a leak), change your Garmin password.",
    "revoke.btn": "Revoke access to my Garmin account",
    "revoke.revoking": "Revoking…",
    "revoke.invalid": "This revocation link is invalid. If you just revoked, the access is already cut.",
    "revoke.done": "The access has been revoked.",
    "revoke.failed": "The revocation failed.",
  },
};

/**
 * Script client commun aux deux pages : dictionnaires EN/FR + `apply()`
 * (re-rendu de tous les éléments `[data-i18n]` ; `data-i18n-html` = la
 * valeur contient du HTML de NOTRE fait : `<strong>`, pseudo `{alias}`
 * déjà échappé) + sélecteur de langue persisté dans `halex-ui-lang` et
 * exposition `window.__HALEX_I18N__` / `window.__HALEX_LANG__` /
 * `window.__HALEX_STR__` pour les handlers de page (états des boutons,
 * messages succès/échec).
 */
export function publicI18nScript(titleKey: "link.title" | "revoke.title", alias: string | null): string {
  const js = [
    "  var I18N = " + JSON.stringify(PUBLIC_PAGE_STRINGS) + ";",
    "  var ALIAS = " + JSON.stringify(alias ?? "") + ";",
    "  var TITLE_KEY = " + JSON.stringify(titleKey) + ";",
    "  window.__HALEX_I18N__ = I18N;",
    "  window.__HALEX_LANG__ = document.documentElement.lang;",
    "  window.__HALEX_STR__ = function (key) {",
    "    return String(I18N[window.__HALEX_LANG__][key]).split('{alias}').join(ALIAS);",
    "  };",
    "  function detect() {",
    "    var nav = (navigator.language || '').toLowerCase();",
    "    return nav.startsWith('fr') ? 'fr' : 'en';",
    "  }",
    "  function forced() {",
    "    try {",
    "      var v = localStorage.getItem('halex-ui-lang');",
    "      if (v === 'en' || v === 'fr') return v;",
    "    } catch (e) {}",
    "    return null;",
    "  }",
    "  function apply(l) {",
    "    window.__HALEX_LANG__ = l;",
    "    document.documentElement.lang = l;",
    "    document.title = I18N[l][TITLE_KEY];",
    "    var els = document.querySelectorAll('[data-i18n]');",
    "    for (var i = 0; i < els.length; i++) {",
    "      var el = els[i];",
    "      var v = I18N[l][el.getAttribute('data-i18n')];",
    "      if (v === undefined) continue;",
    "      v = v.split('{alias}').join(ALIAS);",
    "      if (el.hasAttribute('data-i18n-html')) el.innerHTML = v;",
    "      else el.textContent = v;",
    "    }",
    "  }",
    "  var sel = document.getElementById('langsel');",
    "  sel.value = forced() || 'auto';",
    "  apply(forced() || detect());",
    "  sel.addEventListener('change', function () {",
    "    var v = sel.value;",
    "    if (v === 'auto') {",
    "      try { localStorage.removeItem('halex-ui-lang'); } catch (e) {}",
    "      apply(detect());",
    "    } else {",
    "      try { localStorage.setItem('halex-ui-lang', v); } catch (e) {}",
    "      apply(v);",
    "    }",
    "  });",
  ].join("\n");
  return "<script>\n(function () {\n" + js + "\n})();\n</script>";
}

/**
 * Bloc du sélecteur de langue (bas de page, commun aux deux pages).
 * Les options `English` / `Français` s'affichent dans leur propre langue
 * (pratique courante) ; `Auto` est traduit (`common.langAuto`).
 */
export function langSelectorHtml(lang: PublicLang): string {
  const s = PUBLIC_PAGE_STRINGS[lang];
  return (
    '<p class="langsel">' +
    '  <span data-i18n="common.langLabel">' + s["common.langLabel"] + "</span>\n" +
    '  <select id="langsel" aria-label="Langue">\n' +
    '    <option value="auto" data-i18n="common.langAuto">' + s["common.langAuto"] + "</option>\n" +
    "    <option value=\"en\">English</option>\n" +
    "    <option value=\"fr\">Fran\u00e7ais</option>\n" +
    "  </select>\n" +
    "</p>"
  );
}

/** Styles du sélecteur (à coller dans le `<style>` de chaque page). */
export const LANG_SELECTOR_CSS =
  '.langsel { display: flex; gap: 0.6rem; align-items: center; justify-content: center;\n' +
  "           margin-top: 2.5rem; font-family: \"IBM Plex Mono\", monospace;\n" +
  "           font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.12em;\n" +
  "           color: #7d7a6e; }\n" +
  ".langsel select { background: #171e27; color: #e9e4d6; border: 1px solid #2a3542;\n" +
  "                   border-radius: 0.25rem; padding: 0.3rem 0.5rem;\n" +
  "                   font-size: 0.8rem; text-transform: none; letter-spacing: 0;\n" +
  "                   font-family: \"IBM Plex Mono\", monospace; }";
