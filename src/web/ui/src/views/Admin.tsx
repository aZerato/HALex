import { useEffect, useState, type FormEvent } from "react";
import { api, type CoachView, type CreatedCoach } from "../api.js";
import { Btn, Modal, Panel, Section, Status, inputClass } from "../ui.js";

/**
 * « Administration » — visible UNIQUEMENT par une session admin (route 403
 * sinon, et l'écran n'est pas dans la nav d'un coach simple).
 *
 * L'admin est PUR : il gère les COMPTES (création, clé MCP, TOTP, mot de
 * passe, activer/supprimer) et voit les COMPTEURS (charge athlètes /
 * connexions) — jamais de donnée athlète. Les secrets (clé MCP, secret
 * TOTP) sont affichés UNE SEULE FOIS à la génération.
 */

type Secret =
  | { kind: "created"; value: CreatedCoach }
  | { kind: "key"; coach: CoachView; value: string }
  | { kind: "totp"; coach: CoachView; value: string; uri?: string }
  | null;

export function Admin() {
  const [rows, setRows] = useState<CoachView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<Secret>(null);

  // Formulaire de création.
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [mfaRequired, setMfaRequired] = useState(true);

  function fail(e: unknown) {
    setError(e instanceof Error ? e.message : "Opération impossible.");
  }

  async function refresh() {
    try {
      setRows(await api.admin.list());
    } catch (e) {
      fail(e);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api.admin.create({
        username,
        display_name: displayName,
        password,
        mfa_required: mfaRequired,
      });
      setSecret({ kind: "created", value: r });
      setUsername("");
      setDisplayName("");
      setPassword("");
      await refresh();
    } catch (err) {
      fail(err);
    }
  }

  async function setActive(c: CoachView, isActive: boolean) {
    try {
      await api.admin.setActive(c.id, isActive);
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  async function remove(c: CoachView) {
    if (!window.confirm(`Supprimer le compte « ${c.username} » et TOUTES ses données (athlètes, connexions, politiques) ?`)) return;
    try {
      await api.admin.remove(c.id);
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  async function resetKey(c: CoachView) {
    setError(null);
    try {
      const r = await api.admin.resetMcpKey(c.id);
      setSecret({ kind: "key", coach: c, value: r.mcpApiKey });
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  async function resetTotp(c: CoachView) {
    setError(null);
    try {
      const r = await api.admin.resetTotp(c.id);
      setSecret({ kind: "totp", coach: c, value: r.totpSecret, uri: r.totpUri });
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  async function resetPassword(c: CoachView) {
    const next = window.prompt(`Nouveau mot de passe pour « ${c.username} » (8 caractères minimum) :`);
    if (next == null || next.length < 8) return;
    try {
      await api.admin.resetPassword(c.id, next);
    } catch (e) {
      fail(e);
    }
  }

  return (
    <Section index="05" title="Administration" subtitle="comptes coach — jamais leurs données">
      <div className="space-y-6">
        <Panel>
          <div>
            <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">
              Créer un compte coach
            </p>
            <p className="mt-2 text-sm text-paper-dim leading-relaxed">
              La clé MCP Bearer et le secret TOTP sont générés et affichés
              <span className="text-paper"> une seule fois </span>— à transmettre hors bande
              (jamais par l'UI, jamais re-chargeables).
            </p>
          </div>
          <form onSubmit={submit} className="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-5">
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Identifiant</span>
              <span className="mt-1 block">
                <input className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} minLength={2} />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Nom d'affichage</span>
              <span className="mt-1 block">
                <input className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Mot de passe (8+)</span>
              <span className="mt-1 block">
                <input
                  type="password"
                  className={inputClass}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={8}
                  autoComplete="new-password"
                />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">MFA (TOTP) requis</span>
              <span className="mt-1 block">
                <select
                  className={inputClass}
                  value={mfaRequired ? "yes" : "no"}
                  onChange={(e) => setMfaRequired(e.target.value === "yes")}
                >
                  <option value="yes">Oui (recommandé)</option>
                  <option value="no">Non</option>
                </select>
              </span>
            </label>
            <div className="flex items-end">
              <Btn type="submit">Créer le compte</Btn>
            </div>
          </form>
        </Panel>

        {rows == null ? (
          <p className="font-mono text-xs text-paper-faint">Chargement des comptes…</p>
        ) : (
          <div className="space-y-3">
            {rows.map((c) => (
              <Panel key={c.id}>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                  <div className="min-w-44">
                    <p className="font-mono text-sm text-paper">{c.displayName}</p>
                    <p className="font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">@{c.username}</p>
                  </div>
                  <Status ok={c.isActive} label={c.isActive ? "actif" : "désactivé"} />
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Rôle</p>
                    <p className="font-mono text-sm text-paper">{c.isAdmin ? "admin" : "coach"}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">MFA</p>
                    <p className="font-mono text-sm text-paper">{c.mfaRequired ? "requis" : "aucun"}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Clé MCP</p>
                    <p className="font-mono text-sm text-paper">{c.hasMcpKey ? "posée" : "aucune"}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Charge</p>
                    <p className="font-mono text-sm text-paper">
                      {c.athleteCount} athlète{c.athleteCount > 1 ? "s" : ""} · {c.connectionCount} connexion{c.connectionCount > 1 ? "s" : ""}
                    </p>
                  </div>
                  <div className="ml-auto flex flex-wrap gap-2">
                    <Btn kind="ghost" onClick={() => void resetKey(c)}>
                      Réinitialiser la clé MCP
                    </Btn>
                    <Btn kind="ghost" onClick={() => void resetTotp(c)}>
                      Réinitialiser le TOTP
                    </Btn>
                    <Btn kind="ghost" onClick={() => void resetPassword(c)}>
                      Réinitialiser le mdp
                    </Btn>
                    <Btn kind="ghost" onClick={() => void setActive(c, !c.isActive)}>
                      {c.isActive ? "Désactiver" : "Activer"}
                    </Btn>
                    <Btn kind="danger" onClick={() => void remove(c)}>
                      Supprimer
                    </Btn>
                  </div>
                </div>
              </Panel>
            ))}
          </div>
        )}

        {error && <p className="font-mono text-xs text-signal">{error}</p>}
      </div>

      {secret && (
        <Modal
          title={
            secret.kind === "created"
              ? "Compte créé — secrets affichés une seule fois"
              : secret.kind === "key"
                ? "Nouvelle clé MCP — affichée une seule fois"
                : "Secret TOTP — affiché une seule fois"
          }
          onClose={() => setSecret(null)}
        >
          {secret.kind === "created" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                Transmettez ces secrets HORS BANDE (jamais par l'UI) :
              </p>
              <SecretRows rows={[["Clé MCP (Bearer)", secret.value.mcpApiKey], ["Secret TOTP", secret.value.totpSecret ?? "—"], ["URI TOTP", secret.value.totpUri ?? "—"]]} />
            </>
          )}
          {secret.kind === "key" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                Ancienne clé immédiatement morte. Nouvelle clé du compte « {secret.coach.username} » :
              </p>
              <SecretRows rows={[["Clé MCP (Bearer)", secret.value]]} />
            </>
          )}
          {secret.kind === "totp" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                Secret TOTP du compte « {secret.coach.username} » :
              </p>
              <SecretRows
                rows={[
                  ["Secret TOTP", secret.value] as [string, string],
                  ...(secret.uri ? ([["URI TOTP", secret.uri]] as [string, string][]) : []),
                ]}
              />
            </>
          )}
          <div className="mt-5 flex justify-end">
            <Btn onClick={() => setSecret(null)}>J'ai noté — fermer</Btn>
          </div>
        </Modal>
      )}
    </Section>
  );
}

function SecretRows({ rows }: { rows: [string, string][] }) {
  return (
    <div className="mt-4 space-y-3">
      {rows
        .filter((r) => r[1])
        .map(([label, value]) => (
          <div key={label}>
            <p className="font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">{label}</p>
            <div className="mt-1 font-mono text-sm text-paper break-all bg-ink-800 border hairline p-3 select-all">{value}</div>
          </div>
        ))}
    </div>
  );
}
