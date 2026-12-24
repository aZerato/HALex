import type { ReactNode } from "react";
import { getOverride, setOverride, useT, type LangOverride } from "./i18n";

/**
 * Petits composants partagés de l'UI Coach (esthétique « dossier de
 * confidentialité »). Les textes vivent dans `i18n/{fr,en}.ts`.
 */

export function Section({
  index,
  title,
  subtitle,
  children,
  className = "",
}: {
  index: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={"max-w-6xl mx-auto px-6 py-10 " + className}>
      <div className="flex items-baseline gap-4 mb-6 rise">
        <span className="font-mono text-xs text-signal">{index}</span>
        <h2 className="font-display text-xl font-bold tracking-tight">{title}</h2>
        {subtitle && <span className="font-mono text-[11px] text-paper-faint tracking-[0.12em] uppercase">{subtitle}</span>}
      </div>
      {children}
    </section>
  );
}

export function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={"bg-ink-900 border hairline p-5 " + className}>
      {children}
    </div>
  );
}

export function Masked({ value, length = 10 }: { value: string; length?: number }) {
  const t = useT();
  const shown = value.length <= 3 ? "•••" : value.slice(0, 2) + "•".repeat(length);
  return (
    <span className="font-mono text-paper-dim tracking-wider select-none" aria-label={t("common.maskedAria")}>
      {shown}
    </span>
  );
}

export function Modal({
  title,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const t = useT();
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className={"bg-ink-900 border hairline max-h-[85vh] overflow-y-auto rise " + (wide ? "w-full max-w-3xl" : "w-full max-w-lg")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b hairline">
          <p className="font-mono text-xs tracking-[0.18em] uppercase">{title}</p>
          <button onClick={onClose} className="font-mono text-paper-faint hover:text-paper px-2" aria-label={t("common.close")}>
            ✕
          </button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{label}</span>
      <span className="mt-1 block">
        <span className="block">{children}</span>
        {hint && <span className="font-mono text-[10px] text-paper-faint">{hint}</span>}
      </span>
    </label>
  );
}

export const inputClass =
  "w-full bg-ink-800 border hairline px-3 py-2 font-mono text-sm text-paper focus:border-signal outline-none";

/**
 * Anneau de « chargement » (rotation continue, hérite la couleur courante).
 * Sert les traitements asynchrones : modale Garmin (login SSO + échange de
 * tokens), bascules de confidentialité (écriture de la politique en cours).
 */
export function Spinner({ size = 12 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block rounded-full border animate-spin align-middle"
      style={{
        width: size,
        height: size,
        borderWidth: 2,
        borderStyle: "solid",
        borderColor: "currentColor",
        borderTopColor: "transparent",
      }}
    />
  );
}

/**
 * Modale de CHARGEMENT (non fermable) : bloque l'interaction pendant un
 * traitement asynchrone — ici la prévisualisation « Ce que voit l'IA »
 * (chargement initial, rafraîchissement après une bascule, « afficher plus »).
 * Pas de bouton de fermeture ni de fermeture au clic-fond : c'est un état,
 * pas une décision.
 */
export function LoadingModal({ title, label }: { title: string; label: string }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/80 backdrop-blur-sm p-4">
      <div className="bg-ink-900 border hairline w-full max-w-sm rise">
        <div className="flex items-center gap-3 px-5 py-4 border-b hairline">
          <span className="text-signal">
            <Spinner size={16} />
          </span>
          <p className="font-mono text-xs tracking-[0.18em] uppercase">{title}</p>
        </div>
        <div className="px-5 py-4">
          <p className="font-mono text-[11px] text-paper-dim leading-relaxed">{label}</p>
        </div>
      </div>
    </div>
  );
}

export function Btn({
  children,
  onClick,
  kind = "primary",
  disabled = false,
  type = "button",
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "primary" | "ghost" | "danger";
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  const base = "font-mono text-xs tracking-[0.15em] uppercase px-4 py-2 border transition-colors cursor-pointer whitespace-nowrap";
  const look =
    kind === "primary"
      ? "border-signal text-signal hover:bg-signal hover:text-ink-950"
      : kind === "danger"
        ? "border-signal/60 text-signal hover:bg-signal/10"
        : "border-ink-600 text-paper-dim hover:border-paper-dim hover:text-paper";
  return (
    <button type={type} disabled={disabled} onClick={onClick} className={base + " " + look} >
      {children}
    </button>
  );
}

export function Status({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={"font-mono text-[10px] tracking-[0.15em] uppercase px-2 py-1 " + (ok ? "text-exposed" : "text-signal")}>
      {label}
    </span>
  );
}

/**
 * Sélecteur de langue (option « Auto (navigateur) / English / Français ») :
 * persisté (`halex-ui-lang`) et appliqué à toute l'UI (dont l'écran login).
 * Se met en place dans l'en-tête de l'App et sur l'écran login.
 */
export function LangSelect() {
  const t = useT();
  return (
    <select
      aria-label={t("lang.label")}
      value={getOverride()}
      onChange={(e) => setOverride(e.target.value as LangOverride)}
      className="bg-ink-800 border hairline px-2 py-1 font-mono text-[10px] text-paper-dim focus:border-signal outline-none cursor-pointer"
    >
      <option value="auto">{t("lang.auto")}</option>
      <option value="en">{t("lang.en")}</option>
      <option value="fr">{t("lang.fr")}</option>
    </select>
  );
}
