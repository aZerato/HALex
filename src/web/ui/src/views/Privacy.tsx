import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AthleteRow, type ConnectionRow, type FieldState } from "../api.js";
import { Btn, LoadingModal, Modal, Panel, Section } from "../ui.js";
import { t, useT, type TKey } from "../i18n";

type Category = "workouts" | "metrics" | "comments";
const CATEGORIES: { id: Category; key: TKey }[] = [
  { id: "workouts", key: "priv.catWorkouts" },
  { id: "metrics", key: "priv.catMetrics" },
  { id: "comments", key: "priv.catComments" },
];

/**
 * Plafond de la fenêtre « Ce que voit l'IA » : « afficher plus » double la
 * fenêtre (25 → 50 → …) jusqu'à ce plafond, au-delà duquel on n'élargit plus.
 * Doit rester ≤ le `limit` max de `/api/v1/preview` (500).
 */
const PREVIEW_CAP = 500;

/**
 * Écran 3 — Gouvernance des données & confidentialité.
 *
 * Un bloc PAR PLATEFORME (un par source avec une clé) : pas de liste plate
 * mélangée nolio + trainheroic. À l'intérieur de chaque bloc, les champs du
 * manifeste de la source, groupés par catégorie. Politique globale +
 * surcharge par athlète ; masquage par défaut ; modale
 * d'avertissement obligatoire ; prévisualisation live « Ce que voit l'IA ».
 */
export function Privacy({ initialAthleteId }: { initialAthleteId?: string | null }) {
  const t = useT();
  // Posée par le raccourci « Confidentialité » d'une fiche athlète :
  // l'écran démarre sur l'onglet « Surcharge par athlète » pour cette
  // fiche. À l'absence (navigation par la barre) : comportement par défaut.
  const [scope, setScope] = useState<"global" | "athlete">(initialAthleteId ? "athlete" : "global");
  const [athletes, setAthletes] = useState<AthleteRow[]>([]);
  const [athleteId, setAthleteId] = useState("");
  const [states, setStates] = useState<FieldState[]>([]);
  const [pendingModal, setPendingModal] = useState<FieldState | null>(null);
  // Écritures de politique EN COURS (par scope|source|champ) : la bascule
  // se met en « chargement » (désactivée) pendant la POST + le rafraîchissement.
  const [pending, setPending] = useState<Record<string, true>>({});
  const [preview, setPreview] = useState<string>("");
  const [previewView, setPreviewView] = useState<"workouts" | "metrics" | "athletes" | "manifest">("workouts");
  // Fenêtre d'affichage du payload « Ce que voit l'IA » : on n'affiche que
  // les `previewLimit` premières entrées ; « afficher plus » double la
  // fenêtre (toujours depuis le début, offset 0) jusqu'au plafond.
  const [previewLimit, setPreviewLimit] = useState<number>(25);
  const [previewTotal, setPreviewTotal] = useState<number>(0);
  // Chargement du preview (chargement initial, rafraîchissement après une
  // bascule de politique, « afficher plus ») → modale de chargement.
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  // Garde anti-éclat : la modale n'apparaît que si le chargement dure > 250 ms
  // (pas de flash sur les réponses instantanées du brouillon).
  const [previewSlow, setPreviewSlow] = useState<boolean>(false);
  const previewSlowTimer = useRef<number | null>(null);
  const [error, setError] = useState("");

  // Référentiel des plateformes (pour l'ordre + les libellés des blocs).
  const [sources, setSources] = useState<{ id: string; label: string }[]>([]);
  const [connections, setConnections] = useState<ConnectionRow[]>([]);

  async function refresh() {
    const url =
      scope === "global" ? "/api/v1/privacy?scope=global" : `/api/v1/privacy?scope=athlete&athlete_id=${athleteId}`;
    const rows = await api.get<FieldState[]>(url);
    setStates(rows);
  }

  useEffect(() => {
    Promise.all([
      api.get<AthleteRow[]>("/api/v1/athletes"),
      api.get<{ id: string; label: string }[]>("/api/v1/connectors"),
      api.get<ConnectionRow[]>("/api/v1/connections"),
    ])
      .then(([rows, cons, conns]) => {
        setAthletes(rows);
        setSources(cons);
        setConnections(conns);
        // Fiche imposée par le raccourci (raccrochée si la liste a changé) :
        // on démarre sur la surcharge de cette fiche ; sinon la 1ʳᵉ fiche.
        const first = rows[0];
        const wanted = initialAthleteId ? rows.find((r) => r.id === initialAthleteId) : undefined;
        if (wanted) setAthleteId(wanted.id);
        else if (first) setAthleteId(first.id);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  useEffect(() => {
    if (scope === "athlete" && !athleteId) return;
    void refresh().catch((e) => setError((e as Error).message));
  }, [scope, athleteId]);

  const bySource = useMemo(() => {
    const m: Record<string, FieldState[]> = {};
    for (const s of states) (m[s.source] ??= []).push(s);
    return m;
  }, [states]);

  const connCount = useMemo(() => {
    const m: Record<string, number> = {};
    for (const c of connections) m[c.source] = (m[c.source] ?? 0) + 1;
    return m;
  }, [connections]);

  // Ordre stable des blocs : ordre du registre, sources inconnues en fin.
  const orderedSources = useMemo(() => {
    const known = sources.map((s) => s.id);
    const unknown = Object.keys(bySource).filter((id) => !known.includes(id));
    return [...known, ...unknown];
  }, [sources, bySource]);

  async function toggle(f: FieldState, on: boolean) {
    if (on && f.classification === "sensitive_hidden_by_default") {
      setPendingModal(f);
      return;
    }
    // `athlete_id` (snake_case, comme `confirmSensitive`) : une clé camelCase
    // serait écartée en silence par le parse Zod serveur, et l'écriture
    // atterrit sur une ligne orpheline (athlete_id NULL) sans effet.
    await apply({ scope, athlete_id: scope === "athlete" ? athleteId : undefined, source: f.source, field_key: f.fieldKey, is_exposed: on ? 1 : 0 });
  }

  type ApplyBody = {
    scope: "global" | "athlete";
    source: string;
    field_key: string;
    is_exposed: number;
    acknowledged?: boolean;
    athlete_id?: string;
  };

  async function apply(body: ApplyBody) {
    const key = `${body.scope}|${body.source}|${body.field_key}`;
    setPending((p) => ({ ...p, [key]: true }));
    try {
      const r = await api.post<{ ok: boolean; error?: string }>("/api/v1/privacy", body);
      if (!r.ok) setError(r.error ?? t("priv.rejected"));
      else {
        setError("");
        await refresh();
        void refreshPreview();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending((p) => {
        const n = { ...p };
        delete n[key];
        return n;
      });
    }
  }

  async function confirmSensitive() {
    if (!pendingModal) return;
    const f = pendingModal;
    setPendingModal(null);
    await apply({
      scope,
      athlete_id: scope === "athlete" ? athleteId : undefined,
      source: f.source,
      field_key: f.fieldKey,
      is_exposed: 1,
      acknowledged: true,
    });
  }

  async function refreshPreview() {
    if (!athleteId) return;
    setPreviewLoading(true);
    try {
      const r = await api.get<{ data?: unknown; total?: number }>(
        `/api/v1/preview?athlete_id=${athleteId}&view=${previewView}&source=all&limit=${previewLimit}`,
      );
      // Réponse fenêtrée : on affiche le payload exact (`data`) ; `total`
      // (complet) pilote le bouton « afficher plus ». Réponse non-fenêtrée
      // (note d'erreur, manifeste) : le payload tel quel.
      if (r && typeof r === "object" && "data" in r) {
        setPreview(pretty(r.data));
        setPreviewTotal(typeof r.total === "number" ? r.total : 0);
      } else {
        setPreview(pretty(r));
        setPreviewTotal(0);
      }
    } catch (e) {
      setPreview(`(erreur) ${(e as Error).message}`);
      setPreviewTotal(0);
    } finally {
      setPreviewLoading(false);
    }
  }

  useEffect(() => {
    if (athleteId) void refreshPreview();
  }, [previewView, athleteId, previewLimit]);

  // Garde anti-éclat : la modale de chargement n'apparaît que si le chargement
  // dépasse 250 ms (pas de flash sur les réponses instantanées du brouillon).
  useEffect(() => {
    if (!previewLoading) {
      setPreviewSlow(false);
      return;
    }
    previewSlowTimer.current = window.setTimeout(() => setPreviewSlow(true), 250);
    return () => {
      if (previewSlowTimer.current) window.clearTimeout(previewSlowTimer.current);
    };
  }, [previewLoading]);

  // « Afficher plus » : entrées restantes hors fenêtre + on peut encore
  // élargir (plafond). Fenêtre croissante depuis le début (on double la
  // fenêtre, pas de saut) — la requête repart du début avec un `limit` plus
  // large, d'où un vrai chargement (→ modale).
  const previewHidden = Math.max(0, previewTotal - Math.min(previewTotal, previewLimit));
  const previewCanShowMore = previewHidden > 0 && previewLimit < PREVIEW_CAP;
  function showMore() {
    setPreviewLimit((l) => (l >= PREVIEW_CAP ? l : Math.min(l * 2, PREVIEW_CAP)));
  }

  const previewAthlete = athletes.find((a) => a.id === athleteId);

  const sourceLabel = (id: string) => sources.find((s) => s.id === id)?.label ?? id;

  return (
    <div>
      <Section index="03" title={t("priv.sectionTitle")} subtitle={t("priv.sectionSubtitle")}>
        <div className="flex items-center gap-3 mb-6">
          <button
            onClick={() => setScope("global")}
            className={
              "font-mono text-xs tracking-[0.15em] uppercase px-4 py-2 border " +
              (scope === "global" ? "border-signal text-signal" : "border-ink-600 text-paper-faint")
            }
          >
            {t("priv.global")}
          </button>
          <button
            onClick={() => setScope("athlete")}
            className={
              "font-mono text-xs tracking-[0.15em] uppercase px-4 py-2 border " +
              (scope === "athlete" ? "border-signal text-signal" : "border-ink-600 text-paper-faint")
            }
          >
            {t("priv.perAthlete")}
          </button>
          {scope === "athlete" && (
            <select
              className="bg-ink-800 border hairline px-3 py-2 font-mono text-sm"
              value={athleteId}
              onChange={(e) => setAthleteId(e.target.value)}
            >
              {athletes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.opaque_code} — {a.alias}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="grid lg:grid-cols-2 gap-4">
          <div className="space-y-4">
            {orderedSources.map((src) => {
              const fields = bySource[src] ?? [];
              if (fields.length === 0) return null;
              return (
                <Panel key={src} className="rise">
                  <div className="flex items-baseline gap-3 mb-4">
                    <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-signal">
                      {sourceLabel(src)}
                    </p>
                    {(connCount[src] ?? 0) > 0 ? (
                      <span className="font-mono text-[10px] tracking-[0.12em] uppercase text-exposed">
                        {(connCount[src] ?? 0) === 1
                          ? t("priv.activeKey")
                          : t("priv.activeKeys", { n: String(connCount[src]) })}
                      </span>
                    ) : (
                      <span className="font-mono text-[10px] tracking-[0.12em] uppercase text-warn">
                        {t("priv.noKey")}
                      </span>
                    )}
                  </div>
                  {CATEGORIES.map((cat) => {
                    const list = fields.filter((f) => f.category === cat.id);
                    if (list.length === 0) return null;
                    return (
                      <div key={cat.id} className="mb-4 last:mb-0">
                        <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim mb-2">
                          {t(cat.key)}
                        </p>
                        <ul>
                          {list.map((f) => {
                            const key = `${scope}|${f.source}|${f.fieldKey}`;
                            const isPending = pending[key] === true;
                            return (
                            <li
                              key={f.fieldKey}
                              className="flex items-center justify-between gap-3 py-2 border-b hairline last:border-0"
                            >
                              <div>
                                <p className="text-sm text-paper">{f.label}</p>
                                <p className="font-mono text-[10px] text-paper-faint">
                                  {f.fieldKey}
                                  <span className={f.effectiveScope === "athlete" ? "text-exposed" : ""}>
                                    {f.effectiveScope === "athlete" ? t("priv.scopeAthlete") : t("priv.scopeGlobal")}
                                  </span>
                                </p>
                                {f.classification === "sensitive_hidden_by_default" && (
                                  <span className={"stamp stamp-in mt-1 " + (f.isExposed ? "text-exposed" : "text-warn")}>
                                    {t("priv.hiddenDefault")}
                                  </span>
                                )}
                                {f.classification === "hard_blocked" && (
                                  <span className="stamp stamp-in mt-1 text-signal">{t("priv.hardBlocked")}</span>
                                )}
                              </div>
                              <div className="flex items-center gap-3">
                                {f.classification !== "hard_blocked" && (
                                  <button
                                    className={"toggle" + (isPending ? " opacity-60 animate-pulse" : "")}
                                    role="switch"
                                    aria-checked={f.isExposed === 1}
                                    aria-label={t("priv.toggleAria", { field: f.fieldKey, source: src })}
                                    disabled={isPending}
                                    onClick={() => void toggle(f, f.isExposed !== 1)}
                                  />
                                )}
                                <span className="font-mono text-[10px] w-12 text-right">
                                  {isPending ? (
                                    <span className="text-warn animate-pulse">…</span>
                                  ) : f.isExposed ? (
                                    <span className="text-exposed">{t("priv.exposed")}</span>
                                  ) : (
                                    <span className="text-paper-faint">{t("priv.masked")}</span>
                                  )}
                                </span>
                              </div>
                            </li>
                            );
                          })}
                        </ul>
                      </div>
                    );
                  })}
                </Panel>
              );
            })}
          </div>

          <Panel className="rise rise-2 h-fit lg:sticky lg:top-6">
            <div className="flex items-center justify-between mb-3">
              <p className="font-mono text-[10px] tracking-[0.2em] uppercase">{t("priv.previewTitle")}</p>
              <div className="flex gap-2">
                {(["workouts", "metrics", "athletes", "manifest"] as const).map((v) => (
                  <button
                    key={v}
                    onClick={() => setPreviewView(v)}
                    className={
                      "font-mono text-[10px] tracking-[0.1em] uppercase px-2 py-1 " +
                      (previewView === v ? "text-signal" : "text-paper-faint hover:text-paper-dim")
                    }
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>
            <p className="font-mono text-[10px] text-paper-faint mb-2">
              {previewAthlete
                ? t("priv.previewFor", { code: previewAthlete.opaque_code })
                : t("priv.previewEmpty")}
            </p>
            <pre className="bg-ink-950 border hairline p-4 overflow-x-auto max-h-[420px] font-mono text-xs leading-relaxed text-paper-dim">
              {preview || "…"}
            </pre>
            {previewCanShowMore && (
              <div className="mt-3">
                <Btn kind="ghost" onClick={showMore}>
                  {t("priv.previewShowMore", { n: String(previewHidden) })}
                </Btn>
              </div>
            )}
          </Panel>
        </div>
        {error && <p className="mt-4 font-mono text-xs text-signal">{t("common.error", { message: error })}</p>}
      </Section>

      {previewSlow && <LoadingModal title={t("priv.previewTitle")} label={t("priv.previewLoading")} />}

      {pendingModal && (
        <Modal title={t("priv.warnTitle")} onClose={() => setPendingModal(null)}>
          <p className="text-sm text-paper-dim leading-relaxed">
            {t("priv.warnBody1")}
            <span className="text-paper font-mono">
              {t("priv.warnBodyEm", { field: pendingModal.fieldKey, source: sourceLabel(pendingModal.source) })}
            </span>{" "}
            {t("priv.warnBody2", { label: pendingModal.label })}
          </p>
          <p className="mt-3 text-sm text-paper-dim leading-relaxed">
            {pendingModal.riskNote ?? t("priv.warnDefaultRisk")}
          </p>
          <p className="mt-3 font-mono text-xs text-warn">
            {t("priv.warnAudit")}
          </p>
          <div className="mt-5 flex gap-3">
            <Btn onClick={() => confirmSensitive()}>{t("priv.warnConfirm")}</Btn>
            <Btn kind="ghost" onClick={() => setPendingModal(null)}>
              {t("priv.warnCancel")}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

function pretty(v: unknown): string {
  if (v === undefined || v === null) return t("priv.empty");
  if (typeof v === "string") return v;
  return JSON.stringify(v, null, 2);
}
