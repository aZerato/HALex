import { useEffect, useState } from "react";
import { api, type ConnectionRow, type ConnectorInfo } from "../api.js";
import { Btn, Field, Masked, Modal, Panel, Section, Status, inputClass } from "../ui.js";

/**
 * Écran 1 — Connexions plateformes.
 * Une carte par plateforme, tampon BROUILLON (clé d'activation par source)
 * ou OFFICIELLE. En brouillon : aucune connexion réelle n'est possible —
 * pas de saisie d'identifiants, le bouton « Activer le brouillon » crée la
 * connexion `mock://` (credentials fictifs). En officiel : formulaire
 * dynamique issu de l'`authSchema` (credentials chiffrés AES-256-GCM,
 * jamais réaffichés — masquage ••••).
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

  /** Brouillon : crée la connexion `mock://<source>` (credentials fictifs). */
  async function activateMock(sourceId: string) {
    const c = connectors.find((x) => x.id === sourceId);
    if (!c) return;
    setBusy("mock:" + sourceId);
    try {
      const credentials = Object.fromEntries(
        c.authSchema.map((f) => [f.name, f.name === "base_url" ? `mock://${sourceId}` : "mock"] as const),
      );
      await api.post("/api/v1/connections", {
        source: sourceId,
        label: `${c.label} — Brouillon`,
        credentials,
      });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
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
    setResult((r) => ({ ...r, [id]: "Vérification…" }));
    try {
      const r = await api.post<{ ok?: boolean; error?: string; source: string; accounts: number }>(
        `/api/v1/connections/${id}/sync`,
        {},
      );
      if (r.ok === false) {
        setResult((prev) => ({ ...prev, [id]: r.error ?? "Échec de la vérification" }));
      } else {
        // La vérification = la plateforme répond + les comptes sont découverts
        // (aucune donnée n'est copiée : les lectures sont en direct).
        setResult((prev) => ({
          ...prev,
          [id]:
            r.accounts === 1
              ? "Connexion OK — le compte fonctionne"
              : `Connexion OK — ${r.accounts} comptes fonctionnent`,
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
      <Section index="01" title="Connexions plateformes" subtitle="Identifiants chiffrés">
        <div className="grid md:grid-cols-2 gap-4">
          <div className="space-y-3">
            {connectors.map((c) => {
              const hasConn = connections.some((r) => r.source === c.id);
              return (
                <Panel key={c.id} className="rise rise-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-display font-bold">{c.label}</span>
                    <span
                      className={`stamp ${c.mockActive ? "text-warn" : "text-exposed"}`}
                      title={
                        c.mockActive
                          ? "Clé d'activation brouillon : aucune requête réseau ne sort de HALex"
                          : "API réelle de la plateforme"
                      }
                    >
                      {c.mockActive ? "Brouillon" : "Officielle"}
                    </span>
                  </div>
                  <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                    {c.mockActive
                      ? "Fausse API en mémoire : zéro réseau, état éphémère (perdu au redémarrage). Aucune connexion réelle."
                      : "API réelle : identifiants chiffrés (AES-256-GCM), jamais réaffichés."}
                  </p>
                  <div className="mt-3">
                    {c.mockActive ? (
                      <Btn kind="ghost" disabled={hasConn || busy !== null} onClick={() => void activateMock(c.id)}>
                        {hasConn ? "Brouillon actif" : "Activer le brouillon"}
                      </Btn>
                    ) : (
                      <Btn kind="ghost" disabled={busy !== null} onClick={() => pickConnector(c.id)}>
                        {hasConn ? "Ajouter une connexion" : "Configurer la connexion"}
                      </Btn>
                    )}
                  </div>
                </Panel>
              );
            })}
            {current && !current.mockActive && (
              <Panel className="rise rise-1">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint">
                    Connexion {current.label}
                  </p>
                  <button className="font-mono text-[10px] text-paper-faint hover:text-paper" onClick={() => setSelected("")}>
                    Annuler
                  </button>
                </div>
                <div className="space-y-3">
              {current?.authSchema.map((f) => (
                <Field
                  key={f.name}
                  label={f.label}
                  hint={
                    f.type === "password" || f.type === "apiKey"
                      ? "Chiffré, jamais réaffiché"
                      : f.name === "base_url"
                        ? "Vide = URL de référence"
                        : undefined
                  }
                >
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
              <Btn onClick={save} disabled={busy !== null} type="submit">
                {busy === "save" ? "Enregistrement…" : "Enregistrer (chiffré)"}
              </Btn>
                </div>
              </Panel>
            )}
          </div>

          <div className="space-y-3">
            {connections.map((c) => {
              const connector = connectors.find((x) => x.id === c.source);
              return (
                <Panel key={c.id} className="rise rise-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-baseline gap-3 min-w-0">
                      <span className="font-display font-bold">{connector?.label ?? c.source}</span>
                      <span className="font-mono text-[10px] text-paper-faint">{c.label}</span>
                      <span
                        className={`stamp ${c.mock ? "text-warn" : "text-exposed"}`}
                        title={
                          c.mock
                            ? "Brouillon : fausse API en mémoire (aucune requête réseau) — l'état est éphémère, perdu au redémarrage"
                            : "Connexion officielle : API réelle de la plateforme"
                        }
                      >
                        {c.mock ? "Brouillon" : "Officielle"}
                      </span>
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
                      {busy === "sync:" + c.id ? "Vérification…" : "Vérifier maintenant"}
                    </Btn>
                    <Btn kind="danger" onClick={() => setConfirmDelete(c)} disabled={busy !== null}>
                      Supprimer
                    </Btn>
                  </div>
                  <p className="mt-3 font-mono text-[10px] text-paper-faint tracking-[0.12em]">
                    {c.last_sync_at
                      ? `Dernière vérification : ${new Date(c.last_sync_at).toLocaleString("fr-CA")}`
                      : "Jamais vérifié"}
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
              Les comptes découverts depuis cette connexion (et leurs liaisons
              ATH-XXX) seront également supprimés de la base locale.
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
