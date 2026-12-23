import { useState, type FormEvent } from "react";
import { api } from "./api.js";
import { Btn, LangSelect, inputClass } from "./ui.js";
import { useT } from "./i18n";

/**
 * Écran de login coach — username + mot de passe + code MFA (TOTP).
 * Le champ TOTP est TOUJOURS affiché (même si le compte n'a pas de MFA —
 * le serveur l'ignore) : pas de fuite « qui a MFA ».
 * Affiché UNIQUEMENT si la session n'est pas authentifiée (décidé par le
 * serveur, pas par le client).
 *
 * La langue s'applique ici aussi (auto = navigateur, ou forcée depuis
 * l'en-tête une fois connecté — le choix est persisté).
 */
export function Login({ onOk }: { onOk: () => void }) {
  const t = useT();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(username, password, totp);
      onOk();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("login.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="w-full max-w-sm bg-ink-900 border hairline p-6 rise">
        <p className="font-mono text-[10px] tracking-[0.3em] uppercase text-signal">
          {t("login.tagline")}
        </p>
        <h1 className="font-display text-3xl font-black tracking-tight mt-2">
          HAL<span className="text-signal">ex</span>
        </h1>
        <p className="mt-3 text-sm text-paper-dim leading-relaxed">
          {t("login.intro")}
        </p>
        <form onSubmit={submit} className="mt-6 space-y-4">
          <div>
            <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">
              {t("common.username")}
            </span>
            <input
              className={inputClass}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoFocus
              spellCheck={false}
            />
          </div>
          <div>
            <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">
              {t("login.password")}
            </span>
            <input
              type="password"
              className={inputClass}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          <div>
            <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-dim">
              {t("login.totp")}
            </span>
            <input
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              className={inputClass}
              value={totp}
              onChange={(e) => setTotp(e.target.value.replace(/\D/g, ""))}
              placeholder="000000"
            />
          </div>
          {error && <p className="font-mono text-xs text-signal">{error}</p>}
          <Btn type="submit" disabled={busy}>
            {busy ? t("common.verifying") : t("login.submit")}
          </Btn>
        </form>
        <div className="mt-4 flex justify-end">
          <LangSelect />
        </div>
      </div>
    </div>
  );
}
