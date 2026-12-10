import { useEffect, useState } from "react";
import { api } from "./api.js";
import { Connections } from "./views/Connections.js";
import { Athletes } from "./views/Athletes.js";
import { Privacy } from "./views/Privacy.js";

type View = "connections" | "athletes" | "privacy";

const NAV: { id: View; index: string; label: string }[] = [
  { id: "connections", index: "01", label: "Connexions plateformes" },
  { id: "athletes", index: "02", label: "Référentiel des athlètes" },
  { id: "privacy", index: "03", label: "Gouvernance & confidentialité" },
];

export default function App() {
  const [view, setView] = useState<View>("connections");
  const [mockInstance, setMockInstance] = useState(false);

  // Instance courante : au moins une clé brouillon ON ⇒ toute la session
  // opère sur l'instance brouillon dédiée (HALEX_MOCK_DB_PATH, sandbox).
  useEffect(() => {
    api
      .get<{ instance: "mock" | "real" }>("/api/v1/instance")
      .then((r) => setMockInstance(r.instance === "mock"))
      .catch(() => setMockInstance(false));
  }, []);

  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b hairline">
        <div className="max-w-6xl mx-auto px-6 pt-8 pb-5 flex items-end justify-between gap-6">
          <div>
            <p className="font-mono text-[10px] tracking-[0.3em] uppercase text-signal">
              Sas de confidentialité · Agrégation multi-plateformes
            </p>
            <h1 className="font-display text-4xl font-black tracking-tight mt-1">
              HAL<span className="text-signal">ex</span>
            </h1>
          </div>
          <div className="hidden md:block text-right">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint">
              Protégé les données des athlètes
            </p>
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-dim mt-1">
              Favoriser la confiance
            </p>
          </div>
        </div>
      </header>

      <nav className="border-b hairline">
        <div className="max-w-6xl mx-auto px-6 flex">
          {NAV.map((n) => (
            <button
              key={n.id}
              onClick={() => setView(n.id)}
              className={
                "flex items-baseline gap-3 px-5 py-3 border-b-2 transition-colors " +
                (view === n.id
                  ? "border-signal text-paper"
                  : "border-transparent text-paper-faint hover:text-paper-dim")
              }
            >
              <span className="font-mono text-[10px]">{n.index}</span>
              <span className="font-mono text-xs tracking-[0.15em] uppercase">{n.label}</span>
            </button>
          ))}
        </div>
      </nav>

      {mockInstance && (
        <div className="border-b hairline bg-warn/10">
          <div className="max-w-6xl mx-auto px-6 py-3">
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-warn">
              Instance brouillon (sandbox) active — HALEX_MOCK_DB_PATH
            </p>
            <p className="mt-1 font-mono text-[11px] leading-relaxed text-paper-dim">
              Connexions, comptes, fiches et séances de cette session vont dans l'instance brouillon,
              jamais dans l'instance réelle. Ré-initialiser le brouillon :{" "}
              <span className="text-paper">npm run mock:reset</span> (base remise à zéro, fixtures
              re-semés au redémarrage).
            </p>
          </div>
        </div>
      )}

      <main className="flex-1">
        {view === "connections" && <Connections />}
        {view === "athletes" && <Athletes />}
        {view === "privacy" && <Privacy />}
      </main>

      <footer className="border-t hairline">
        <div className="max-w-6xl mx-auto px-6 py-4 flex justify-between">
          <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-faint">
            HALex — auto-hébergé · SQLite local
          </p>
        </div>
      </footer>
    </div>
  );
}
