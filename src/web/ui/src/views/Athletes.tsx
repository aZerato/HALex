import { useEffect, useState } from "react";
import { api, type AthleteRow } from "../api.js";
import { Btn, Field, Modal, Panel, Redacted, Section, inputClass } from "../ui.js";

type WorkoutRow = { date: string; title: string; source: string; duration_min: number | null };

/**
 * Écran 2 — Référentiel des athlètes & liaison de comptes.
 * Nom réel uniquement dans cette UI privée ; code opaque ATH-XXX généré.
 */
export function Athletes() {
  const [athletes, setAthletes] = useState<AthleteRow[]>([]);
  const [realName, setRealName] = useState("");
  const [alias, setAlias] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");

  // liaison
  const [linking, setLinking] = useState<AthleteRow | null>(null);
  const [accountsBySource, setAccountsBySource] = useState<Record<string, { id: string; label: string }[]>>({});
  const [pending, setPending] = useState<Record<string, string>>({}); // source -> account id

  // prévision des séances
  const [workouts, setWorkouts] = useState<Record<string, WorkoutRow[]>>({});

  async function refresh() {
    const rows = await api.get<AthleteRow[]>("/api/v1/athletes");
    setAthletes(rows);
    for (const a of rows) {
      void api
        .get<WorkoutRow[]>(`/api/v1/athletes/${a.id}/workouts?days=14`)
        .then((w) => setWorkouts((p) => ({ ...p, [a.id]: w })))
        .catch(() => {});
    }
  }

  useEffect(() => {
    void refresh().catch((e) => setError((e as Error).message));
  }, []);

  async function create() {
    try {
      await api.post("/api/v1/athletes", { real_name: realName, alias, coach_notes: notes });
      setRealName("");
      setAlias("");
      setNotes("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function openLinking(a: AthleteRow) {
    setLinking(a);
    const sources = JSON.parse(a.linked || "[]") as { source: string }[];
    const bySource: Record<string, { id: string; label: string }[]> = {};
    const conns = await api.get<{ id: string; source: string }[]>("/api/v1/connections");
    for (const c of conns) {
      if (sources.some((s) => s.source === c.source)) continue;
      try {
        bySource[c.source] = await api.get<{ id: string; label: string }[]>(
          `/api/v1/connections/${c.id}/accounts`,
        );
      } catch {
        /* connexion non testée / compte absent */
      }
    }
    setAccountsBySource(bySource);
  }

  async function link(source: string, accountId: string) {
    if (!linking) return;
    try {
      await api.post(`/api/v1/athletes/${linking.id}/links`, { source, platform_account_id: accountId });
      setPending((p) => ({ ...p, [source]: "" }));
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div>
      <Section index="02" title="Référentiel des athlètes" subtitle="Pseudonymisation ATH-XXX + liaison multi-comptes">
        <div className="grid md:grid-cols-3 gap-4">
          <Panel className="rise rise-1 md:row-span-1">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint mb-3">
              Nouvelle fiche athlète
            </p>
            <div className="space-y-3">
              <Field label="Nom réel (UI privée uniquement)">
                <input className={inputClass} value={realName} onChange={(e) => setRealName(e.target.value)} />
              </Field>
              <Field label="Pseudo IA (ex. Faucon)">
                <input className={inputClass} value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="Faucon" />
              </Field>
              <Field label="Notes privées coach (jamais transmises au MCP)">
                <textarea className={inputClass} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </Field>
              <Btn onClick={() => void create()} disabled={!realName || !alias} type="submit">
                Créer la fiche (ATH-XXX auto)
              </Btn>
            </div>
          </Panel>

          <div className="md:col-span-2 space-y-3">
            {athletes.map((a) => {
              const linked = JSON.parse(a.linked || "[]") as { source: string }[];
              return (
                <Panel key={a.id} className="rise rise-2">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-baseline gap-4">
                      <span className="font-display text-lg font-black tracking-tight">{a.alias}</span>
                      <span className="font-mono text-xs text-signal">{a.opaque_code}</span>
                      <span className="text-paper-faint text-sm">
                        <Redacted text={a.real_name} />
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      {linked.length === 0 && (
                        <span className="font-mono text-[10px] text-paper-faint tracking-[0.15em] uppercase">
                          Aucun compte lié
                        </span>
                      )}
                      {linked.map((s) => (
                        <span key={s.source} className="font-mono text-[10px] tracking-[0.15em] uppercase text-paper-dim">
                          {s.source}
                        </span>
                      ))}
                      <Btn kind="ghost" onClick={() => void openLinking(a)}>
                        Lier un compte
                      </Btn>
                    </div>
                  </div>
                  <div className="mt-4 border-t hairline pt-3">
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint mb-2">
                      Séances récentes (14 j) — par source
                    </p>
                    {workouts[a.id]?.length ? (
                      <ul className="grid sm:grid-cols-2 gap-x-6">
                        {workouts[a.id]?.slice(0, 8).map((w, i) => (
                          <li key={i} className="flex gap-3 font-mono text-xs text-paper-dim">
                            <span className="text-paper-faint w-16 shrink-0">{w.date}</span>
                            <span className="w-14 shrink-0 text-signal">{w.source}</span>
                            <span className="truncate">{w.title}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="font-mono text-xs text-paper-faint">
                        Aucune séance synchronisée sur 14 j (lien de comptes + synchro requis).
                      </p>
                    )}
                  </div>
                </Panel>
              );
            })}
          </div>
        </div>
      </Section>

      {linking && (
        <Modal title={`Liaison de comptes — ${linking.opaque_code}`} onClose={() => setLinking(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4">
            Rattache un compte de plateforme au pseudonyme. La provenance (`source`) est conservée
            sur chaque séance — jamais d'unification en blob indifférenciable.
          </p>
          {Object.entries(accountsBySource).length === 0 ? (
            <p className="font-mono text-xs text-paper-faint">
              Aucun compte disponible : connectez d'abord une plateforme et synchronisez.
            </p>
          ) : (
            Object.entries(accountsBySource).map(([source, list]) => (
              <div key={source} className="mb-4">
                <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-signal mb-2">{source}</p>
                {list.map((acc) => {
                  const isPending = pending[source] === acc.id;
                  return (
                    <div key={acc.id} className="flex items-center justify-between gap-3 mb-2">
                      <span className="font-mono text-sm text-paper-dim">{acc.label}</span>
                      {isPending ? (
                        <span className="font-mono text-[10px] text-exposed tracking-[0.15em] uppercase">lié</span>
                      ) : (
                        <Btn kind="ghost" onClick={() => void link(source, acc.id)}>
                          Lier à {linking.opaque_code}
                        </Btn>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </Modal>
      )}
      {error && <p className="max-w-6xl mx-auto px-6 font-mono text-xs text-signal">{error}</p>}
    </div>
  );
}
