import { Fragment, useEffect, useState } from "react";
import { api, type ConnectionRow, type ConnectorInfo } from "../api.js";
import { Btn, Field, Masked, Modal, Panel, Section, Status, inputClass } from "../ui.js";
import { fmtDateTime, useLang, useT } from "../i18n";

/**
 * Écran 1 — Connexions par plateforme.
 * Une carte par plateforme, tampon BROUILLON (clé d'activation par source)
 * ou Réelle. En brouillon : aucune connexion réelle n'est possible —
 * pas de saisie d'identifiants, le bouton « Activer le brouillon » crée la
 * connexion `mock://` (credentials fictifs). En Réelle : formulaire
 * dynamique issu de l'`authSchema` (credentials chiffrés AES-256-GCM,
 * jamais réaffichés — masquage ••••).
 *
 * GARMIN : pas de « Configurer la connexion » ici — la connexion se crée
 * sur la fiche de l'athlète (écran 02), 1 mode par athlète (clé API ou
 * SSO, pas les deux). La carte n'est qu'un rappel + raccourci.
 */
export function Connections({ onGoToAthletes }: { onGoToAthletes: () => void }) {
  const t = useT();
  const lang = useLang();
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [connections, setConnections] = useState<ConnectionRow[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<Record<string, string>>({});
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [codeSent, setCodeSent] = useState(false);
  const [result, setResult] = useState<Record<string, { ok: boolean; text: string }>>({});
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
  // Garmin : la connexion se crée et se gère sur la fiche de l'athlète
  // (écran 02, 1 mode par athlète) — pas affichée ici : pas de clé/identifiant
  // à exposer sur la page 01. La suppression reste possible sur la fiche.
  const visibleConnections = connections.filter((c) => c.source !== "garmin");

  function pickConnector(id: string) {
    setSelected(id);
    setCodeSent(false);
    const c = connectors.find((x) => x.id === id);
    // `base_url` n'est PAS saisi dans l'UI (l'URL par défaut de la plateforme
    // est toujours utilisée) — l'émulation passe par l'API / les tests.
    setForm(Object.fromEntries((c?.authSchema ?? []).filter((f) => f.name !== "base_url").map((f) => [f.name, ""] as const)));
  }

  /**
   * QuickCoach — « Envoyer le code » (le 1er pas de la capture) : HALex
   * appelle `sendLogInCode` côté serveur ; le code à usage unique arrive
   * dans la boîte mail du compte (jamais affiché). Puis : coller le code +
   * Enregistrer (la capture — plus de double e-mail : l'Enregistrer ne
   * ré-envoie PAS le code).
   */
  async function sendLoginCode() {
    if (!current) return;
    setBusy("qc-code");
    setCodeSent(false);
    try {
      // Pas de `base_url` : l'URL de référence QuickCoach (défaut).
      await api.post("/api/v1/connections/quickcoach/login-code", {
        email: form.email ?? "",
      });
      setCodeSent(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Brouillon : crée la connexion `mock://<source>` (credentials fictifs).
   * L'autorité du brouillon est la clé d'env par source — pas de `base_url`
   * (plus d'URL saisie dans l'UI).
   */
  async function activateMock(sourceId: string) {
    const c = connectors.find((x) => x.id === sourceId);
    if (!c) return;
    setBusy("mock:" + sourceId);
    try {
      const credentials = Object.fromEntries(
        c.authSchema.filter((f) => f.name !== "base_url").map((f) => [f.name, "mock"] as const),
      );
      await api.post("/api/v1/connections", {
        source: sourceId,
        label: `${c.label} — ${t("conn.draft")}`,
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
      // La création vérifie d'office (passe unique : credentials + découverte)
      // : le résultat remonte dans la réponse et s'affiche sur la carte.
      const r = await api.post<{ id: string; check: { ok: boolean; accounts?: number; error?: string } }>(
        "/api/v1/connections",
        { source: current.id, label: label || current.label, credentials: form },
      );
      setResult((prev) => ({
        ...prev,
        [r.id]: {
          ok: r.check.ok === true,
          text: r.check.ok
            ? r.check.accounts === 1
              ? t("conn.createdOne")
              : t("conn.createdMany", { n: String(r.check.accounts ?? 0) })
            : t("conn.createdFail", { error: r.check.error ?? t("conn.createdUnknown") }),
        },
      }));
      setForm({});
      setLabel("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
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
      <Section index="01" title={t("nav.connections")} subtitle={t("conn.sectionSubtitle")}>
        <div className="grid md:grid-cols-2 gap-4">
          <div className="space-y-3">
            {connectors.map((c) => {
              const hasConn = connections.some((r) => r.source === c.id);
              return (
                <Panel key={c.id} className="rise rise-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-display font-bold">{c.label}</span>
                    {c.mockActive && (
                      <span
                        className="stamp text-warn"
                        title={t("conn.draftTitle")}>
                        {t("conn.draft")}
                      </span>
                    )}
                  </div>
                  {c.id === "garmin" ? (
                    <>
                      <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                        {c.mockActive
                          ? t("conn.garminMock")
                          : t("conn.garminReal")}
                      </p>
                      <div className="mt-3">
                        <Btn kind="ghost" disabled={busy !== null} onClick={onGoToAthletes}>
                          {t("conn.openAthletes")}
                        </Btn>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                        {c.mockActive
                          ? t("conn.mockNote")
                          : t("conn.realNote")}
                      </p>
                      <div className="mt-3">
                        {c.mockActive ? (
                          <Btn kind="ghost" disabled={hasConn || busy !== null} onClick={() => void activateMock(c.id)}>
                            {hasConn ? t("conn.draftActive") : t("conn.draftActivate")}
                          </Btn>
                        ) : (
                          <Btn kind="ghost" disabled={busy !== null} onClick={() => pickConnector(c.id)}>
                            {hasConn ? t("conn.addConn") : t("conn.configure")}
                          </Btn>
                        )}
                      </div>
                    </>
                  )}
                </Panel>
              );
            })}
            {current && !current.mockActive && (
              <Panel className="rise rise-1">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint">
                    {t("conn.heading", { label: current.label })}
                  </p>
                  <button className="font-mono text-[10px] text-paper-faint hover:text-paper" onClick={() => setSelected("")}>
                    {t("common.cancel")}
                  </button>
                </div>
                <div className="space-y-3">
                  {/* Ordre cohérent QuickCoach : e-mail → bouton « Envoyer le
                      code » → code. Le champ `base_url` n'est PAS rendu (toutes
                      plateformes — l'URL par défaut est toujours utilisée). */}
                  {(current?.authSchema ?? []).filter((f) => f.name !== "base_url").map((f) => (
                    <Fragment key={f.name}>
                      <Field
                        label={f.label}
                        hint={
                          f.type === "password" || f.type === "apiKey"
                            ? t("conn.hintEncrypted")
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
                      {current.id === "quickcoach" && f.name === "email" && (
                        <div>
                          <Btn
                            kind="ghost"
                            disabled={busy !== null || !form.email?.trim()}
                            onClick={() => void sendLoginCode()}
                          >
                            {busy === "qc-code" ? t("conn.qcCodeSending") : t("conn.qcSendCode")}
                          </Btn>
                          <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                            {codeSent ? t("conn.qcCodeSent") : t("conn.qcSendCodeHint")}
                          </p>
                        </div>
                      )}
                    </Fragment>
                  ))}
                  <Field label={t("conn.labelField")}>
                    <input className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={current?.label} />
                  </Field>
                  <Btn onClick={save} disabled={busy !== null} type="submit">
                    {busy === "save" ? t("conn.saving") : t("conn.save")}
                  </Btn>
                </div>
              </Panel>
            )}
          </div>

          <div className="space-y-3">
            {visibleConnections.map((c) => {
              const connector = connectors.find((x) => x.id === c.source);
              return (
                <Panel key={c.id} className="rise rise-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-baseline gap-3 min-w-0">
                      <span className="font-display font-bold">{connector?.label ?? c.source}</span>
                      <span className="font-mono text-[10px] text-paper-faint">{c.label}</span>
                      {c.mock && (
                      <span
                        className="stamp text-warn"
                        title={t("conn.draftTitle")}>
                        {t("conn.draft")}
                      </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      {/* Les connexions Garmin ne sont pas affichées ici (elles se
                          gèrent sur la fiche athlète) : les lignes restantes sont
                          donc toutes non-Garmin → indicateur masqué systématique. */}
                      <span className="font-mono text-xs" title={t("conn.maskedTitle")}>
                        <Masked value="encrypted" length={12} />
                      </span>
                      {result[c.id] !== undefined && (
                        <Status ok={result[c.id]!.ok} label={result[c.id]!.text} />
                      )}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-2">
                    <Btn kind="danger" onClick={() => setConfirmDelete(c)} disabled={busy !== null}>
                      {t("common.delete")}
                    </Btn>
                  </div>
                  <p className="mt-3 font-mono text-[10px] text-paper-faint tracking-[0.12em]">
                    {c.last_sync_at
                      ? t("common.lastCheck", { when: fmtDateTime(c.last_sync_at, lang) })
                      : t("common.neverChecked")}
                    {c.last_sync_error ? ` — ${c.last_sync_error}` : ""}
                  </p>
                </Panel>
              );
            })}
            {visibleConnections.length === 0 && (
              <Panel className="rise rise-2 text-center">
                <p className="font-mono text-xs text-paper-faint py-6">
                  {t("conn.none")}
                  <br />
                  <span className="text-paper-dim">{t("conn.noneHint")}</span>
                </p>
              </Panel>
            )}
          </div>
        </div>
        {error && (
          <p className="mt-4 font-mono text-xs text-signal">
            {t("common.error", { message: error })}
          </p>
        )}
      </Section>

      {confirmDelete && (
        <Modal title={t("conn.delTitle")} onClose={() => setConfirmDelete(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4">
            {t("conn.delBody", { label: confirmDelete.label, source: confirmDelete.source })}
            <br />
            <span className="text-signal">
              {t("conn.delWarn")}
            </span>
          </p>
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setConfirmDelete(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn kind="danger" onClick={() => void remove()}>
              {t("conn.delConfirm")}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}
