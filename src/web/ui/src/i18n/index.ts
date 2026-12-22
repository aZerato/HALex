/**
 * i18n de l'UI Coach — EN / FR.
 *
 * Règle de langue :
 *  - FORCÉE (option de l'UI, sélecteur dans l'en-tête / écran login) :
 *    `en` ou `fr`, persistée dans `localStorage` (`halex-ui-lang`) ;
 *  - sinon AUTO = langue du navigateur (`navigator.language`) :
 *    préfixe `fr` → français, tout le reste → anglais.
 *
 * Les chaînes vivent dans les fichiers de ressources `fr.ts` / `en.ts`
 * (aucun texte durci dans les vues). `t()` = lecture hors-composant ;
 * `useT()` = lecture réactive (re-rendu au changement de langue).
 */
import { useSyncExternalStore } from "react";
import en from "./en.js";
import fr, { type TKey } from "./fr.js";

export type Lang = "en" | "fr";
export type { TKey };
export type LangOverride = "auto" | Lang;

const DICTS: Record<Lang, Record<TKey, string>> = { en, fr };

const STORAGE_KEY = "halex-ui-lang";

/** Langue du navigateur : `fr…` → fr, sinon en (défaut). */
function browserLang(): Lang {
  const nav = (typeof navigator !== "undefined" && navigator.language ? navigator.language : "").toLowerCase();
  return nav.startsWith("fr") ? "fr" : "en";
}

function readOverride(): LangOverride {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "en" || v === "fr" || v === "auto" ? v : "auto";
  } catch {
    return "auto";
  }
}

let override: LangOverride = readOverride();

export function effectiveLang(): Lang {
  return override === "auto" ? browserLang() : override;
}

export function getOverride(): LangOverride {
  return override;
}

const subs = new Set<() => void>();
function emit() {
  for (const fn of [...subs]) fn();
}

/** Fixe la langue forcée (ou `auto`) : persistée + `<html lang>`/titre + re-rendu. */
export function setOverride(v: LangOverride): void {
  override = v;
  try {
    localStorage.setItem(STORAGE_KEY, v);
  } catch {
    /* stockage indisponible : la langue reste valable pour la session */
  }
  applyToDocument();
  emit();
}

/** Langue courante, réactive (hook). */
export function useLang(): Lang {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    effectiveLang,
  );
}

function applyToDocument(): void {
  const lang = effectiveLang();
  const d = DICTS[lang];
  document.documentElement.lang = lang;
  document.title = d["app.pageTitle"];
  document.querySelector('meta[name="description"]')?.setAttribute("content", d["app.pageDescription"]);
}

/** À appeler UNE FOIS au démarrage (avant le rendu) : `<html lang>`, titre, meta. */
export function initI18n(): void {
  applyToDocument();
}

function render(tpl: string, params?: Record<string, string>): string {
  if (!params) return tpl;
  return tpl.replace(/\{(\w+)\}/g, (_m, name: string) => params[name] ?? "");
}

/** Traduction hors-composant (handlers, `window.confirm`, …) : langue courante. */
export function t(key: TKey, params?: Record<string, string>): string {
  return render(DICTS[effectiveLang()][key], params);
}

/** Traduction réactive (composants) : re-rendu au changement de langue. */
export function useT(): (key: TKey, params?: Record<string, string>) => string {
  const lang = useLang();
  return (key, params) => render(DICTS[lang][key], params);
}

/** Locale d'affichage des dates/heures selon la langue courante. */
export function localeOf(lang: Lang): string {
  return lang === "fr" ? "fr-CA" : "en-CA";
}

export function fmtDateTime(ts: number, lang: Lang): string {
  return new Date(ts).toLocaleString(localeOf(lang));
}

export function fmtDate(ts: number, lang: Lang): string {
  return new Date(ts).toLocaleDateString(localeOf(lang));
}
