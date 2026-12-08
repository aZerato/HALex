import { useEffect, useMemo, useState } from "react";
import { api, type AthleteRow, type FieldState } from "../api.js";
import { Btn, Modal, Panel, Section } from "../ui.js";

type Category = "workouts" | "metrics" | "comments";
const CATEGORIES: { id: Category; label: string }[] = [
  { id: "workouts", label: "Séances" },
  { id: "metrics", label: "Biométrie / Readiness" },
  { id: "comments", label: "Commentaires & Santé" },
];

/**
 * Écran 3 — Gouvernance des données & confidentialité.
 * Politique globale + surcharge par athlète ; masquage par défaut (Loi 25) ;
 * modale d'avertissement obligatoire ; prévisualisation live « Ce que voit l'IA ».
 */
export function Privacy() {
  const [scope, setScope] = useState<"global" | "athlete">("global");
  const [athletes, setAthletes] = useState<AthleteRow[]>([]);
  const [athleteId, setAthleteId] = useState("");
  const [states, setStates] = useState<FieldState[]>([]);
  const [pendingModal, setPendingModal] = useState<FieldState | null>(null);
  const [preview, setPreview] = useState<string>("");
  const [previewView, setPreviewView] = useState<"workouts" | "metrics" | "athletes" | "manifest">("workouts");
  const [error, setError] = useState("");

  async function refresh() {
    const url =
      scope === "global" ? "/api/v1/privacy?scope=global" : `/api/v1/privacy?scope=athlete&athlete_id=${athleteId}`;
    const rows = await api.get<FieldState[]>(url);
    setStates(rows);
  }

  useEffect(() => {
    api
      .get<AthleteRow[]>("/api/v1/athletes")
      .then((rows) => {
        setAthletes(rows);
        const first = rows[0];
        if (first) setAthleteId(first.id);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  useEffect(() => {
    if (scope === "athlete" && !athleteId) return;
    void refresh().catch((e) => setError((e as Error).message));
  }, [scope, athleteId]);

  const grouped = useMemo(() => {
    const g: Record<Category, FieldState[]> = { workouts: [], metrics: [], comments: [] };
    for (const s of states) g[s.category]?.push(s);
    return g;
  }, [states]);

  async function toggle(f: FieldState, on: boolean) {
    if (on && f.classification === "sensitive_hidden_by_default") {
      setPendingModal(f);
      return;
    }
    await apply({ scope, athleteId, source: f.source, field_key: f.fieldKey, is_exposed: on ? 1 : 0 });
  }

  async function apply(body: Record<string, unknown>) {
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

  return (
    <div>
      <Section
        index="03"
        title="Gouvernance des données & confidentialité"
        subtitle="Masquage par défaut · Loi 25"
      >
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
            {CATEGORIES.map((cat) => (
              <Panel key={cat.id} className="rise">
                <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-signal mb-3">
                  {cat.label}
                </p>
                {grouped[cat.id].length === 0 ? (
                  <p className="font-mono text-xs text-paper-faint">Aucun champ dans cette catégorie.</p>
                ) : (
                  <ul>
                    {grouped[cat.id].map((f) => (
                      <li key={f.source + f.fieldKey} className="flex items-center justify-between gap-3 py-2 border-b hairline last:border-0">
                        <div>
                          <p className="text-sm text-paper">{f.label}</p>
                          <p className="font-mono text-[10px] text-paper-faint">
                            {f.source} · {f.fieldKey}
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
                              className="toggle"
                              role="switch"
                              aria-checked={f.isExposed === 1}
                              aria-label={`Exposer ${f.fieldKey}`}
                              onClick={() => void toggle(f, f.isExposed !== 1)}
                            />
                          )}
                          <span className="font-mono text-[10px] w-12 text-right">
                            {f.isExposed ? (
                                  <span className="text-exposed">EXPOSÉ</span>
                                ) : (
                                  <span className="text-paper-faint">MASQUÉ</span>
                                )}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
            ))}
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
        <Modal title="Avertissement — champ sensible (Loi 25)" onClose={() => setPendingModal(null)}>
          <p className="text-sm text-paper-dim leading-relaxed">
            Vous allez exposer le champ <span className="text-paper font-mono">{pendingModal.fieldKey}</span> (
            {pendingModal.label}) à l'agent IA / MCP.
          </p>
          <p className="mt-3 text-sm text-paper-dim leading-relaxed">
            {pendingModal.riskNote ??
              "Ce champ peut contenir des données de santé ou d'identité. Sa divulgation à un LLM (y compris local) engage la responsabilité du coach : Loi 25 (Québec), RGPD, secret professionnel."}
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
