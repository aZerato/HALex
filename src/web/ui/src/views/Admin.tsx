import { useEffect, useState, type FormEvent } from "react";
import { api, type CoachView, type CreatedCoach } from "../api.js";
import { Btn, Modal, Panel, Section, Status, inputClass } from "../ui.js";
import { useT } from "../i18n";

/**
 * « Administration » — visible UNIQUEMENT par une session admin (route 403
 * sinon, et l'écran n'est pas dans la nav d'un coach simple).
 *
 * L'admin : il gère les COMPTES (création, clé MCP, TOTP, mot de
 * passe, activer/supprimer) et voit les COMPTEURS (charge athlètes /
 * connexions) — jamais de donnée athlète. Les secrets (clé MCP, secret
 * TOTP) sont affichés UNE SEULE FOIS à la génération.
 *
 * Les textes vivent dans `i18n/{fr,en}.ts`.
 */

type Secret =
  | { kind: "created"; value: CreatedCoach }
  | { kind: "key"; coach: CoachView; value: string }
  | { kind: "totp"; coach: CoachView; value: string; uri?: string }
  | null;

export function Admin() {
  const t = useT();
  const [rows, setRows] = useState<CoachView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<Secret>(null);

  // Formulaire de création.
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [mfaRequired, setMfaRequired] = useState(true);

  function fail(e: unknown) {
    setError(e instanceof Error ? e.message : t("common.opFailed"));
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
    if (!window.confirm(t("admin.removeConfirm", { username: c.username }))) return;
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
    const next = window.prompt(t("admin.resetPassPrompt", { username: c.username }));
    if (next == null || next.length < 8) return;
    try {
      await api.admin.resetPassword(c.id, next);
    } catch (e) {
      fail(e);
    }
  }

  return (
    <Section index="02" title={t("nav.admin")} subtitle={t("admin.sectionSubtitle")}>
      <div className="space-y-6">
        <Panel>
          <div>
            <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-signal">
              {t("admin.createTitle")}
            </p>
            <p className="mt-2 text-sm text-paper-dim leading-relaxed">
              {t("admin.createBody1")}
              <span className="text-paper"> {t("common.once")} </span>
              {t("admin.createBody2")}
            </p>
          </div>
          <form onSubmit={submit} className="mt-4 grid gap-4 md:grid-cols-2 lg:grid-cols-5">
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("common.username")}</span>
              <span className="mt-1 block">
                <input className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} minLength={2} />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("admin.displayName")}</span>
              <span className="mt-1 block">
                <input className={inputClass} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </span>
            </label>
            <label className="block">
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("admin.passwordField")}</span>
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
              <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">{t("admin.mfaRequiredField")}</span>
              <span className="mt-1 block">
                <select
                  className={inputClass}
                  value={mfaRequired ? "yes" : "no"}
                  onChange={(e) => setMfaRequired(e.target.value === "yes")}
                >
                  <option value="yes">{t("admin.mfaYes")}</option>
                  <option value="no">{t("admin.mfaNo")}</option>
                </select>
              </span>
            </label>
            <div className="flex items-end">
              <Btn type="submit">{t("admin.createBtn")}</Btn>
            </div>
          </form>
        </Panel>

        {rows == null ? (
          <p className="font-mono text-xs text-paper-faint">{t("admin.loading")}</p>
        ) : (
          <div className="space-y-3">
            {rows.map((c) => (
              <Panel key={c.id}>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                  <div className="min-w-44">
                    <p className="font-mono text-sm text-paper">{c.displayName}</p>
                    <p className="font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">@{c.username}</p>
                  </div>
                  <Status ok={c.isActive} label={c.isActive ? t("admin.active") : t("admin.inactive")} />
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("common.role")}</p>
                    <p className="font-mono text-sm text-paper">{c.isAdmin ? t("admin.roleAdmin") : t("admin.roleCoach")}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("admin.mfaLabel")}</p>
                    <p className="font-mono text-sm text-paper">{c.mfaRequired ? t("admin.mfaOn") : t("admin.mfaOff")}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("admin.mcpLabel")}</p>
                    <p className="font-mono text-sm text-paper">{c.hasMcpKey ? t("admin.keyOn") : t("admin.keyOff")}</p>
                  </div>
                  <div>
                    <p className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{t("admin.loadLabel")}</p>
                    <p className="font-mono text-sm text-paper">
                      {t("admin.loadValue", {
                        a: String(c.athleteCount),
                        sA: c.athleteCount > 1 ? "s" : "",
                        c: String(c.connectionCount),
                        sC: c.connectionCount > 1 ? "s" : "",
                      })}
                    </p>
                  </div>
                  <div className="ml-auto flex flex-wrap gap-2">
                    <Btn kind="ghost" onClick={() => void resetKey(c)}>
                      {t("sec.mcpReset")}
                    </Btn>
                    <Btn kind="ghost" onClick={() => void resetTotp(c)}>
                      {t("admin.resetTotp")}
                    </Btn>
                    <Btn kind="ghost" onClick={() => void resetPassword(c)}>
                      {t("admin.resetPass")}
                    </Btn>
                    <Btn kind="ghost" onClick={() => void setActive(c, !c.isActive)}>
                      {c.isActive ? t("admin.deactivate") : t("admin.activate")}
                    </Btn>
                    <Btn kind="danger" onClick={() => void remove(c)}>
                      {t("common.delete")}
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
              ? t("admin.createdTitle")
              : secret.kind === "key"
                ? t("admin.keyTitle")
                : t("admin.totpTitle")
          }
          onClose={() => setSecret(null)}
        >
          {secret.kind === "created" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                {t("admin.createdBody")}
              </p>
              <SecretRows
                rows={[
                  [t("admin.rowKey"), secret.value.mcpApiKey],
                  [t("admin.rowTotp"), secret.value.totpSecret ?? "—"],
                  [t("admin.rowUri"), secret.value.totpUri ?? "—"],
                ]}
              />
            </>
          )}
          {secret.kind === "key" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                {t("admin.keyBody", { username: secret.coach.username })}
              </p>
              <SecretRows rows={[[t("admin.rowKey"), secret.value]]} />
            </>
          )}
          {secret.kind === "totp" && (
            <>
              <p className="text-sm text-paper-dim leading-relaxed">
                {t("admin.totpBody", { username: secret.coach.username })}
              </p>
              <SecretRows
                rows={[
                  [t("admin.rowTotp"), secret.value] as [string, string],
                  ...(secret.uri ? ([[t("admin.rowUri"), secret.uri]] as [string, string][]) : []),
                ]}
              />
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
