import { useEffect, useState } from "react";
import { api, type ConnectionRow, type ConnectorInfo } from "../api.js";
import { Btn, Field, Masked, Modal, Panel, Section, Status, inputClass } from "../ui.js";

/**
 * Écran 1 — Connexions plateformes.
 * Formulaire dynamique issu de l'`authSchema` du connecteur ; les credentials
 * sont chiffrés (AES-256-GCM) et jamais réaffichés (masquage ••••).
 */
export function Connections() {
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connections, setConnections] = useState<ConnectionRow[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<Record<string, string>>({});
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<ConnectionRow | null>(null);

  async function refresh() {
    try {
      const [cs, rows] = await Promise.all([
        api.get<ConnectorInfo[]>("/api/v1/connectors"),
        api.get<ConnectionRow[]>("/api/v1/connections"),
      ]);
      setConnectors(cs);
      setConnections(rows);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const current = connectors.find((c) => c.id === selected);

  function pickConnector(id: string) {
    setSelected(id);
    const c = connectors.find((x) => x.id === id);
    setForm(Object.fromEntries(c?.authSchema.map((f) => [f.name, ""] as const) ?? []));
  }

  async function save() {
    if (!current) return;
    setBusy("save");
    try {
      await api.post("/api/v1/connections", {
        source: current.id,
        label: label || current.label,
        credentials: form,
      });
      setForm({});
      setLabel("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function test(id: string) {
    setBusy("test:" + id);
    setResult((r) => ({ ...r, [id]: "En cours…" }));
    try {
      const r = await api.post<{ ok: boolean; error?: string }>(`/api/v1/connections/${id}/test`, {});
      setResult((prev) => ({ ...prev, [id]: r.ok ? "Connexion validée" : r.error ?? "Échec" }));
    } catch (e) {
      setResult((prev) => ({ ...prev, [id]: (e as Error).message }));
    } finally {
      setBusy(null);
    }
  }

  async function sync(id: string) {
    setBusy("sync:" + id);
    setResult((r) => ({ ...r, [id]: "Synchronisation…" }));
    try {
      const r = await api.post<{ ok?: boolean; error?: string; source: string; workouts: number; metrics: number }>(
        `/api/v1/connections/${id}/sync`,
        {},
      );
      if (r.ok === false) {
        setResult((prev) => ({ ...prev, [id]: r.error ?? "Échec de la synchronisation" }));
      } else {
        setResult((prev) => ({
          ...prev,
          [id]: `Synchro OK — ${r.workouts} séances · ${r.metrics} métriques`,
        }));
      }
      await refresh();
    } catch (e) {
      setResult((prev) => ({ ...prev, [id]: (e as Error).message }));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!confirmDelete) return;
    const id = confirmDelete.id;
    setConfirmDelete(null);
    setBusy("del:" + id);
    try {
      await api.del(`/api/v1/connections/${id}`);
      setResult((r) => {
        const next = { ...r };
        delete next[id];
        return next;
      });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <Section index="01" title="Connexions plateformes" subtitle="Identifiants chiffrés au repos (AES-256-GCM)">
        <div className="grid md:grid-cols-2 gap-4">
          <Panel className="rise rise-1">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint mb-3">
              Nouvelle connexion
            </p>
            <div className="space-y-3">
              <Field label="Source (registre des connecteurs)">
                <select className={inputClass} value={selected} onChange={(e) => pickConnector(e.target.value)}>
                  <option value="">— Choisir —</option>
                  {connectors.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </Field>
              {current?.authSchema.map((f) => (
                <Field key={f.name} label={f.label} hint={f.type === "password" || f.type === "apiKey" ? "Chiffré, jamais réaffiché" : undefined}>
                  <input
                    className={inputClass}
                    type={f.type === "password" ? "password" : "text"}
                    value={form[f.name] ?? ""}
                    onChange={(e) => setForm((p) => ({ ...p, [f.name]: e.target.value }))}
                  />
                </Field>
              ))}
              <Field label="Libellé">
                <input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={current?.label} />
              </Field>
              <Btn onClick={save} disabled={!current || busy !== null} type="submit">
                {busy === "save" ? "Enregistrement…" : "Enregistrer (chiffré)"}
              </Btn>
            </div>
          </Panel>

          <div className="space-y-3">
            {connections.map((c) => {
              const connector = connectors.find((x) => x.id === c.source);
              return (
                <Panel key={c.id} className="rise rise-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-baseline gap-3 min-w-0">
                      <span className="font-display font-bold">{connector?.label ?? c.source}</span>
                      <span className="font-mono text-[10px] text-paper-faint">{c.label}</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-xs" title="Credentials masqués (AES-256-GCM)">
                        <Masked value="encrypted" length={12} />
                      </span>
                      {result[c.id] !== undefined && (
                        <Status ok={!result[c.id]!.toLowerCase().includes("échec")} label={result[c.id]!} />
                      )}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-2">
                    <Btn kind="ghost" onClick={() => void test(c.id)} disabled={busy !== null}>
                      {busy === "test:" + c.id ? "Test…" : "Tester la connexion"}
                    </Btn>
                    <Btn onClick={() => void sync(c.id)} disabled={busy !== null}>
                      {busy === "sync:" + c.id ? "Synchronisation…" : "Synchroniser maintenant"}
                    </Btn>
                    <Btn kind="danger" onClick={() => setConfirmDelete(c)} disabled={busy !== null}>
                      Supprimer
                    </Btn>
                  </div>
                  <p className="mt-3 font-mono text-[10px] text-paper-faint tracking-[0.12em]">
                    {c.last_sync_at
                      ? `Dernière synchro : ${new Date(c.last_sync_at).toLocaleString("fr-CA")}`
                      : "Jamais synchronisé"}
                    {c.last_sync_error ? ` — ${c.last_sync_error}` : ""}
                  </p>
                </Panel>
              );
            })}
            {connections.length === 0 && (
              <Panel className="rise rise-2 text-center">
                <p className="font-mono text-xs text-paper-faint py-6">
                  Aucune connexion enregistrée.
                  <br />
                  <span className="text-paper-dim">Choisissez une source à gauche.</span>
                </p>
              </Panel>
            )}
          </div>
        </div>
        {error && (
          <p className="mt-4 font-mono text-xs text-signal">
            Erreur : {error}
          </p>
        )}
      </Section>

      {confirmDelete && (
        <Modal title="Supprimer la connexion" onClose={() => setConfirmDelete(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4">
            Supprimer <span className="text-paper">{confirmDelete.label}</span> ({confirmDelete.source}) ?
            <br />
            <span className="text-signal">
              Les comptes, séances et métriques synchronisés depuis cette connexion seront
              également supprimés de la base locale.
            </span>
          </p>
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setConfirmDelete(null)}>
              Annuler
            </Btn>
            <Btn kind="danger" onClick={() => void remove()}>
              Confirmer la suppression
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}
