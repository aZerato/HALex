import { useEffect, useState } from "react";
import { api, type Me } from "./api.js";
import { Connections } from "./views/Connections.js";
import { Athletes } from "./views/Athletes.js";
import { Privacy } from "./views/Privacy.js";
import { Security } from "./views/Security.js";
import { Admin } from "./views/Admin.js";
import { Login } from "./Login.js";
import { LangSelect } from "./ui.js";
import { useT, type TKey } from "./i18n";

type View = "connections" | "athletes" | "privacy" | "security" | "admin";

type AuthState =
  | { status: "checking" }
  | { status: "login" }
  | { status: "ok"; me: Me };

// Nav PAR RÔLE : l'admin est pur — il ne voit que « Ma sécurité » +
// « Administration » (les écrans coach ne le concernent pas ; côté
// serveur, les routes coach lui sont refusées en 403).
const NAV_COACH: { id: View; index: string; key: TKey }[] = [
  { id: "connections", index: "01", key: "nav.connections" },
  { id: "athletes", index: "02", key: "nav.athletes" },
  { id: "privacy", index: "03", key: "nav.privacy" },
  { id: "security", index: "04", key: "nav.security" },
];
const NAV_ADMIN: { id: View; index: string; key: TKey }[] = [
  { id: "security", index: "01", key: "nav.security" },
  { id: "admin", index: "02", key: "nav.admin" },
];

export default function App() {
  const t = useT();
  const [view, setView] = useState<View>("connections");
  const [mockInstance, setMockInstance] = useState(false);
  const [auth, setAuth] = useState<AuthState>({ status: "checking" });
  // Fiche ciblée pour l'écran Gouvernance & confidentialité : posée par le
  // raccourci « Confidentialité » d'une fiche athlète (onglet
  // « Surcharge par athlète » pré-sélectionné) ; nulle = navigation
  // classique (comportement par défaut de l'écran).
  const [privacyTarget, setPrivacyTarget] = useState<string | null>(null);

  // Porte d'auth : l'AUTORITÉ est le serveur (il y a toujours au moins un
  // admin : l'auth est TOUJOURS active). Le profil de session (role admin,
  // MFA, clé MCP) vient de /api/v1/auth/me APRÈS login.
  useEffect(() => {
    // Relatif : l'app est « à la racine » derrière Caddy (cf. Caddyfile).
    fetch("api/v1/auth/status")
      .then((r) => r.json() as Promise<{ authenticated: boolean }>)
      .then((s) => {
        if (!s.authenticated) setAuth({ status: "login" });
        else
          api
            .me()
            .then((me) => setAuth({ status: "ok", me }))
            .catch(() => setAuth({ status: "login" }));
      })
      .catch(() => setAuth({ status: "login" }));
  }, []);

  // Instance courante : au moins une clé brouillon ON ⇒ toute la session
  // opère sur l'instance brouillon dédiée (HALEX_MOCK_DB_PATH, sandbox).
  // TOUS les hooks d'App DOIVENT être avant les retours précoces (règle
  // des hooks React : un effet conditionnel fait throw « Too many
  // re-renders » au passage login → écran principal).
  useEffect(() => {
    api
      .get<{ instance: "mock" | "real" }>("/api/v1/instance")
      .then((r) => setMockInstance(r.instance === "mock"))
      .catch(() => setMockInstance(false));
  }, []);

  if (auth.status === "checking") {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="font-mono text-xs tracking-[0.2em] uppercase text-paper-faint">
          {t("app.checking")}
        </p>
      </div>
    );
  }
  if (auth.status === "login") {
    return (
      <Login
        onOk={() =>
          api
            .me()
            .then((me) => setAuth({ status: "ok", me }))
            .catch(() => setAuth({ status: "login" }))
        }
      />
    );
  }

  const me = auth.me;
  const nav = me.isAdmin ? NAV_ADMIN : NAV_COACH;
  // Garde : un état de vue obsolète (ex. re-login en tant qu'admin) retombe
  // sur la 1re vue autorisée — jamais un écran hors nav.
  const effectiveView: View = nav.some((n) => n.id === view) ? view : nav[0]!.id;

  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b hairline">
        <div className="max-w-6xl mx-auto px-6 pt-8 pb-5 flex items-end justify-between gap-6">
          <div>
            <p className="font-mono text-[10px] tracking-[0.3em] uppercase text-signal">
              {t("app.tagline")}
            </p>
            <h1 className="font-display text-4xl font-black tracking-tight mt-1">
              HAL<span className="text-signal">ex</span>
            </h1>
          </div>
          <div className="text-right">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint">
              {me.isAdmin ? t("app.roleAdmin") : t("app.roleCoach")}
            </p>
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-dim mt-1">
              {me.isAdmin
                ? t("app.connectedAdmin", { username: me.username })
                : t("app.connected", { username: me.username })}
            </p>
            <button
              onClick={() => {
                void api.logout().then(() => window.location.reload());
              }}
              className="mt-2 px-3 py-1.5 border border-signal/40 font-mono text-[10px] tracking-[0.2em] uppercase text-signal hover:bg-signal/10 transition-colors"
            >
              {t("app.logout")}
            </button>
            {/* Option de langue (Auto = navigateur / English / Français), persistée. */}
            <div className="mt-2 flex justify-end">
              <LangSelect />
            </div>
          </div>
        </div>
      </header>

      <nav className="border-b hairline">
        <div className="max-w-6xl mx-auto px-6 flex overflow-x-auto">
          {nav.map((n) => (
            <button
              key={n.id}
              onClick={() => {
                // Une entrée « Gouvernance » par la barre de navigation
                // repart du comportement par défaut de l'écran (pas de
                // fiche imposée — la fiche ciblée vient du raccourci).
                if (n.id === "privacy") setPrivacyTarget(null);
                setView(n.id);
              }}
              className={
                "flex items-baseline gap-3 px-5 py-3 border-b-2 transition-colors whitespace-nowrap " +
                (effectiveView === n.id
                  ? "border-signal text-paper"
                  : "border-transparent text-paper-faint hover:text-paper-dim")
              }
            >
              <span className="font-mono text-[10px]">{n.index}</span>
              <span className="font-mono text-xs tracking-[0.15em] uppercase">{t(n.key)}</span>
            </button>
          ))}
        </div>
      </nav>

      {mockInstance && (
        <div className="border-b hairline bg-warn/10">
          <div className="max-w-6xl mx-auto px-6 py-3">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-warn">
              {t("app.mockTitle")}
            </p>
            <p className="mt-1 font-mono text-[11px] leading-relaxed text-paper-dim">
              {t("app.mockBody")}
              <span className="text-paper">npm run mock:reset</span>
              {t("app.mockBody2")}
            </p>
          </div>
        </div>
      )}

      <main className="flex-1">
        {effectiveView === "connections" && <Connections onGoToAthletes={() => setView("athletes")} />}
        {effectiveView === "athletes" && (
          <Athletes
            onOpenPrivacy={(athleteId) => {
              setPrivacyTarget(athleteId);
              setView("privacy");
            }}
          />
        )}
        {effectiveView === "privacy" && <Privacy initialAthleteId={privacyTarget} />}
        {effectiveView === "security" && <Security me={me} />}
        {effectiveView === "admin" && me.isAdmin && <Admin />}
      </main>

      <footer className="border-t hairline">
        <div className="max-w-6xl mx-auto px-6 py-4">
          <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint text-center">
            HALex · <a href="https://github.com/aZerato/halex" target="_blank" rel="noopener noreferrer" className="text-paper hover:underline">{t("app.github")}</a>
          </p>
        </div>
      </footer>
    </div>
  );
}
