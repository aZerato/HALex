import { useEffect, useState, type FormEvent } from "react";
import { api, type Me } from "../api.js";
import { Btn, Modal, Panel, Section, inputClass } from "../ui.js";
import { fmtDate, useLang, useT } from "../i18n";

/**
 * « Ma sécurité » — auto-service du compte connecté :
 *  - MFA (TOTP) : activation / ré-enrôlement (secret affiché UNE SEULE FOIS) ;
 *  - Clé MCP : état + réinitialisation (nouvelle clé affichée UNE SEULE FOIS) ;
 *  - Mot de passe : changement (l'actuel est exigé).
 */
export function Security({ me: initial }: { me: Me }) {
  const t = useT();
  const lang = useLang();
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
    setError(e instanceof Error ? e.message : t("common.opFailed"));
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
      setError(t("sec.passMismatch"));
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
    <Section index={me.isAdmin ? "01" : "04"} title={t("nav.security")} subtitle={t("sec.sectionSubtitle")}>
      <div className="space-y-6">
        <Panel>
          <div className="flex flex-wrap items-center gap-x-8 gap-y-2">
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("common.username")}</p>
              <p className="font-mono text-sm text-paper">{me.username}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("common.role")}</p>
              <p className="font-mono text-sm text-paper">{me.isAdmin ? t("sec.roleAdmin") : t("sec.roleCoach")}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("sec.mfaLabel")}</p>
              <p className="font-mono text-sm text-paper">{me.mfaRequired ? t("sec.mfaRequired") : t("sec.mfaNone")}</p>
            </div>
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("sec.mcpKeyLabel")}</p>
              <p className="font-mono text-sm text-paper">
                {me.hasMcpKey
                  ? t("sec.mcpActive") + (me.mcpKeyCreatedAt ? t("sec.mcpSince", { date: fmtDate(me.mcpKeyCreatedAt, lang) }) : "")
                  : t("sec.mcpNone")}
              </p>
            </div>
          </div>
        </Panel>

        <Panel>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">
                {t("sec.mfaTitle")}
              </p>
              <p className="mt-1 text-sm text-paper-dim leading-relaxed">
                {t("sec.mfaBody1")}
                <span className="text-paper">{t("common.once")}</span>
                {t("sec.mfaBody2")}
              </p>
            </div>
            <Btn kind="primary" disabled={busy} onClick={() => void enableMfa()}>
              {me.mfaRequired ? t("sec.mfaReenroll") : t("sec.mfaEnable")}
            </Btn>
          </div>
        </Panel>

        {/* L'admin n'a AUCUNE clé MCP (il est pur) : le bloc n'est pas
            affiché pour une session admin. */}
        {!me.isAdmin && (
          <Panel>
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">{t("sec.mcpTitle")}</p>
                <p className="mt-1 text-sm text-paper-dim leading-relaxed">
                  {t("sec.mcpBody")}
                </p>
              </div>
              <Btn kind="ghost" disabled={busy} onClick={() => void resetKey()}>
                {t("sec.mcpReset")}
              </Btn>
            </div>
          </Panel>
        )}

        <Panel>
          <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">{t("sec.passTitle")}</p>
          <form onSubmit={changePassword} className="mt-4 grid gap-4 md:grid-cols-3">
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("sec.passCurrent")}</span>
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
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("sec.passNext")}</span>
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
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("sec.passConfirm")}</span>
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
                {t("sec.passBtn")}
              </Btn>
              {passDone && <span className="font-mono text-xs text-exposed">{t("sec.passDone")}</span>}
            </div>
          </form>
        </Panel>

        {error && <p className="font-mono text-xs text-signal">{error}</p>}
      </div>

      {secret && (
        <Modal title={secret.kind === "mfa" ? t("sec.mfaSecretTitle") : t("sec.mcpSecretTitle")} onClose={() => setSecret(null)}>
          <p className="text-sm text-paper-dim leading-relaxed">
            {secret.kind === "mfa"
              ? t("sec.mfaSecretBody")
              : t("sec.mcpSecretBody")}
          </p>
          <div className="mt-4 font-mono text-sm text-paper break-all bg-ink-800 border hairline p-3 select-all">
            {secret.value}
          </div>
          {secret.hint && (
            <>
              <p className="mt-3 font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">{t("sec.totpUriLabel")}</p>
              <div className="mt-1 font-mono text-xs text-paper-dim break-all bg-ink-800 border hairline p-3 select-all">
                {secret.hint}
              </div>
            </>
          )}
          <div className="mt-5 flex justify-end">
            <Btn onClick={() => setSecret(null)}>{t("common.notedClose")}</Btn>
          </div>
        </Modal>
      )}
    </Section>
  );
}
