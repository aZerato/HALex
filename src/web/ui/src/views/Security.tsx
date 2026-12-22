import { useEffect, useState, type FormEvent } from "react";
import { api, type Me } from "../api.js";
import { Btn, Modal, Panel, Section, inputClass } from "../ui.js";

/**
 * « Ma sécurité » — auto-service du compte connecté :
 *  - MFA (TOTP) : activation / ré-enrôlement (secret affiché UNE SEULE FOIS) ;
 *  - Clé MCP : état + réinitialisation (nouvelle clé affichée UNE SEULE FOIS) ;
 *  - Mot de passe : changement (l'actuel est exigé).
 */
export function Security({ me: initial }: { me: Me }) {
  const [me, setMe] = useState<Me>(initial);
  const [secret, setSecret] = useState<{ kind: "mfa" | "key"; value: string; hint?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Le profil est rafraîchi par l'App après chaque action (login MFA, clé).
  useEffect(() => {
    setMe(initial);
  }, [initial]);

  const [passCurrent, setPassCurrent] = useState("");
  const [passNext, setPassNext] = useState("");
  const [passConfirm, setPassConfirm] = useState("");
  const [passDone, setPassDone] = useState(false);

  function fail(e: unknown) {
    setError(e instanceof Error ? e.message : "Opération impossible.");
    setBusy(false);
  }

  async function enableMfa() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.enableMfa();
      setSecret({ kind: "mfa", value: r.totpSecret, hint: r.totpUri });
      setMe(await api.me());
    } catch (e) {
      fail(e);
      return;
    }
    setBusy(false);
  }

  async function resetKey() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.resetMcpKey();
      setSecret({ kind: "key", value: r.mcpApiKey });
      setMe(await api.me());
    } catch (e) {
      fail(e);
      return;
    }
    setBusy(false);
  }

  async function changePassword(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setPassDone(false);
    if (passNext !== passConfirm) {
      setError("Le nouveau mot de passe et sa confirmation ne correspondent pas.");
      return;
    }
    setBusy(true);
    try {
      await api.changePassword(passCurrent, passNext);
      setPassCurrent("");
      setPassNext("");
      setPassConfirm("");
      setPassDone(true);
    } catch (e) {
      fail(e);
      return;
    }
    setBusy(false);
  }

  return (
    <Section index={me.isAdmin ? "01" : "05"} title="Ma sécurité" subtitle="compte, MFA, clé MCP">
      <div className="space-y-6">
        <Panel>
          <div className="flex flex-wrap items-center gap-x-8 gap-y-2">
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Identifiant</p>
              <p className="font-mono text-sm text-paper">{me.username}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Rôle</p>
              <p className="font-mono text-sm text-paper">{me.isAdmin ? "Administration" : "Coach"}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">MFA (TOTP)</p>
              <p className="font-mono text-sm text-paper">{me.mfaRequired ? "Requise" : "Non configurée"}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">Clé MCP</p>
              <p className="font-mono text-sm text-paper">
                {me.hasMcpKey
                  ? `Active${me.mcpKeyCreatedAt ? ` — obtenue le ${new Date(me.mcpKeyCreatedAt).toLocaleDateString()}` : ""}`
                  : "Aucune"}
              </p>
            </div>
          </div>
        </Panel>

        <Panel>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">
                Authentification multi-facteurs (TOTP)
              </p>
              <p className="mt-1 text-sm text-paper-dim leading-relaxed">
                Le login exige alors le code à 6 chiffres en plus du mot de passe
                (appli de type OTPAuth / 1Password). Le secret est affiché{" "}
                <span className="text-paper">une seule fois</span> après génération.
              </p>
            </div>
            <Btn kind="primary" disabled={busy} onClick={() => void enableMfa()}>
              {me.mfaRequired ? "Ré-enregistrer le MFA" : "Activer le MFA"}
            </Btn>
          </div>
        </Panel>

        {/* L'admin n'a AUCUNE clé MCP (il est pur) : le bloc n'est pas
            affiché pour une session admin. */}
        {!me.isAdmin && (
          <Panel>
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">Clé MCP (API / agent IA)</p>
                <p className="mt-1 text-sm text-paper-dim leading-relaxed">
                  Bearer du MCP Streamable HTTP — elle IDENTIFIE ce compte : la clé de A ne voit
                  que les ATH-XXX de A. La réinitialisation tue immédiatement l'ancienne clé.
                </p>
              </div>
              <Btn kind="ghost" disabled={busy} onClick={() => void resetKey()}>
                Réinitialiser la clé MCP
              </Btn>
            </div>
          </Panel>
        )}

        <Panel>
          <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">Changer le mot de passe</p>
          <form onSubmit={changePassword} className="mt-4 grid gap-4 md:grid-cols-3">
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Actuel</span>
              <span className="mt-1 block">
                <input
                  type="password"
                  className={inputClass}
                  value={passCurrent}
                  onChange={(e) => setPassCurrent(e.target.value)}
                  autoComplete="current-password"
                />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Nouveau (8+)</span>
              <span className="mt-1 block">
                <input
                  type="password"
                  className={inputClass}
                  value={passNext}
                  onChange={(e) => setPassNext(e.target.value)}
                  autoComplete="new-password"
                />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">Confirmation</span>
              <span className="mt-1 block">
                <input
                  type="password"
                  className={inputClass}
                  value={passConfirm}
                  onChange={(e) => setPassConfirm(e.target.value)}
                  autoComplete="new-password"
                />
              </span>
            </label>
            <div className="md:col-span-3 flex items-center gap-4">
              <Btn type="submit" disabled={busy}>
                Changer le mot de passe
              </Btn>
              {passDone && <span className="font-mono text-xs text-exposed">Mot de passe mis à jour.</span>}
            </div>
          </form>
        </Panel>

        {error && <p className="font-mono text-xs text-signal">{error}</p>}
      </div>

      {secret && (
        <Modal title={secret.kind === "mfa" ? "Secret MFA — affiché une seule fois" : "Nouvelle clé MCP — affichée une seule fois"} onClose={() => setSecret(null)}>
          <p className="text-sm text-paper-dim leading-relaxed">
            {secret.kind === "mfa"
              ? "Enregistrez ce secret (ou scannez l'URI) dans votre gestionnaire de mots de passe MAINTENANT : il ne sera jamais re-affiché. Puis confirmez avec votre premier code."
              : "Copiez cette clé MAINTENANT : elle ne sera jamais re-affichée. Configurez votre agent IA (MCP) avec elle — l'ancienne clé est immédiatement morte."}
          </p>
          <div className="mt-4 font-mono text-sm text-paper break-all bg-ink-800 border hairline p-3 select-all">
            {secret.value}
          </div>
          {secret.hint && (
            <>
              <p className="mt-3 font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">URI d'enrôlement</p>
              <div className="mt-1 font-mono text-xs text-paper-dim break-all bg-ink-800 border hairline p-3 select-all">
                {secret.hint}
              </div>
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
