import { useEffect, useMemo, useState } from "react";
import { api, type AthleteRow, type ConnectionRow, type FieldState } from "../api.js";
import { Btn, Modal, Panel, Section } from "../ui.js";

type Category = "workouts" | "metrics" | "comments";
const CATEGORIES: { id: Category; label: string }[] = [
  { id: "workouts", label: "Séances" },
  { id: "metrics", label: "Biométrie / Readiness" },
  { id: "comments", label: "Commentaires & Santé" },
];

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
      if (!r.ok) setError(r.error ?? "Refus du pare-feu.");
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
    try {
      const r = await api.get<unknown>(
        `/api/v1/preview?athlete_id=${athleteId}&view=${previewView}&source=all`,
      );
      setPreview(pretty(r));
    } catch (e) {
      setPreview(`(erreur) ${(e as Error).message}`);
    }
  }

  useEffect(() => {
    if (athleteId) void refreshPreview();
  }, [previewView, athleteId]);

  const previewAthlete = athletes.find((a) => a.id === athleteId);

  const sourceLabel = (id: string) => sources.find((s) => s.id === id)?.label ?? id;

  return (
    <div>
      <Section index="03" title="Gouvernance des données & confidentialité" subtitle="Par plateforme · Par athlète">
        <div className="flex items-center gap-3 mb-6">
          <button
            onClick={() => setScope("global")}
            className={
              "font-mono text-xs tracking-[0.15em] uppercase px-4 py-2 border " +
              (scope === "global" ? "border-signal text-signal" : "border-ink-600 text-paper-faint")
            }
          >
            Politique globale
          </button>
          <button
            onClick={() => setScope("athlete")}
            className={
              "font-mono text-xs tracking-[0.15em] uppercase px-4 py-2 border " +
              (scope === "athlete" ? "border-signal text-signal" : "border-ink-600 text-paper-faint")
            }
          >
            Surcharge par athlète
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
                        {connCount[src]} clé{(connCount[src] ?? 0) > 1 ? "s" : ""} active{(connCount[src] ?? 0) > 1 ? "s" : ""}
                      </span>
                    ) : (
                      <span className="font-mono text-[10px] tracking-[0.12em] uppercase text-warn">
                        aucune clé
                      </span>
                    )}
                  </div>
                  {CATEGORIES.map((cat) => {
                    const list = fields.filter((f) => f.category === cat.id);
                    if (list.length === 0) return null;
                    return (
                      <div key={cat.id} className="mb-4 last:mb-0">
                        <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim mb-2">
                          {cat.label}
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
                                    {f.effectiveScope === "athlete" ? " · surcharge" : " · global"}
                                  </span>
                                </p>
                                {f.classification === "sensitive_hidden_by_default" && (
                                  <span className={"stamp stamp-in mt-1 " + (f.isExposed ? "text-exposed" : "text-warn")}>
                                    Masqué par défaut
                                  </span>
                                )}
                                {f.classification === "hard_blocked" && (
                                  <span className="stamp stamp-in mt-1 text-signal">Bloqué structurellement</span>
                                )}
                              </div>
                              <div className="flex items-center gap-3">
                                {f.classification !== "hard_blocked" && (
                                  <button
                                    className={"toggle" + (isPending ? " opacity-60 animate-pulse" : "")}
                                    role="switch"
                                    aria-checked={f.isExposed === 1}
                                    aria-label={`Exposer ${f.fieldKey} (${src})`}
                                    disabled={isPending}
                                    onClick={() => void toggle(f, f.isExposed !== 1)}
                                  />
                                )}
                                <span className="font-mono text-[10px] w-12 text-right">
                                  {isPending ? (
                                    <span className="text-warn animate-pulse">…</span>
                                  ) : f.isExposed ? (
                                    <span className="text-exposed">EXPOSÉ</span>
                                  ) : (
                                    <span className="text-paper-faint">MASQUÉ</span>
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
              <p className="font-mono text-[10px] tracking-[0.2em] uppercase">Ce que voit l'IA</p>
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
                ? `Payload anonymisé exact retourné par le serveur MCP pour ${previewAthlete.opaque_code}`
                : "Sélectionnez un athlète (onglet surcharge) pour la prévisualisation."}
            </p>
            <pre className="bg-ink-950 border hairline p-4 overflow-x-auto max-h-[420px] font-mono text-xs leading-relaxed text-paper-dim">
              {preview || "…"}
            </pre>
          </Panel>
        </div>
        {error && <p className="mt-4 font-mono text-xs text-signal">Erreur : {error}</p>}
      </Section>

      {pendingModal && (
        <Modal title="Avertissement — champ sensible" onClose={() => setPendingModal(null)}>
          <p className="text-sm text-paper-dim leading-relaxed">
            Vous allez exposer le champ{" "}
            <span className="text-paper font-mono">
              {pendingModal.fieldKey} — {sourceLabel(pendingModal.source)}
            </span>{" "}
            ({pendingModal.label}) à l'agent IA / MCP.
          </p>
          <p className="mt-3 text-sm text-paper-dim leading-relaxed">
            {pendingModal.riskNote ??
              "Ce champ peut contenir des données de santé ou d'identité. Sa divulgation à un LLM (y compris local) engage la responsabilité du coach (Loi 25 (Québec), RGPD, secret professionnel, …)."}
          </p>
          <p className="mt-3 font-mono text-xs text-warn">
            Le passage à ON sera horodaté dans le registre (audit).
          </p>
          <div className="mt-5 flex gap-3">
            <Btn onClick={() => confirmSensitive()}>J'ai lu — exposer le champ</Btn>
            <Btn kind="ghost" onClick={() => setPendingModal(null)}>
              Annuler (reste masqué)
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

function pretty(v: unknown): string {
  if (v === undefined || v === null) return "(vide)";
  if (typeof v === "string") return v;
  return JSON.stringify(v, null, 2);
}
