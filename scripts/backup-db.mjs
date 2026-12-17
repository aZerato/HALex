// Backup cohérent de la base SQLite HALex — `VACUUM INTO` (snapshot atomique,
// WAL repliée dans le fichier de backup). Sûr même si l'app tourne (Docker :
// service en service, WAL, accès concurrents) : pas de copie de fichier « à
// chaud » qui capturerait une base incohérente.
//
// Le chemin de base :
//   1. `process.env.HALEX_DB_PATH` (posé par le compose — `/data/halex.db`),
//   2. sinon `HALEX_DB_PATH` du `.env` (dév, repo),
//   3. sinon défaut `./data/halex.db`.
//
// Usage :
//   local (dév)  : npm run backup:db
//   Docker       : docker compose exec halex node scripts/backup-db.mjs
//
// Le backup est posé dans `<dossier de base>/backups/halex-AAAAJJJJ-HHMMSS.db`,
// vérifié par `integrity_check`. La base source n'est PAS modifiée. Pour le
// récupérer sur l'hôte (Docker) :
//   docker compose cp halex:/data/backups/<fichier> <dossier-hôte>/
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

/** `HALEX_DB_PATH` du `.env` (dév) — même règle que l'app. */
function envDbPath() {
  const envFile = path.join(process.cwd(), ".env");
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*HALEX_DB_PATH=(.*)\s*$/);
      if (m) {
        const v = m[1].replace(/^"|"$/g, "").trim();
        if (v) return path.resolve(process.cwd(), v);
      }
    }
  }
  return path.resolve(process.cwd(), "data/halex.db");
}

const dbPath = process.env.HALEX_DB_PATH
  ? path.resolve(process.env.HALEX_DB_PATH)
  : envDbPath();

if (!fs.existsSync(dbPath)) {
  console.error(`Aucune base à sauvegarder : ${dbPath}`);
  process.exit(1);
}

const dir = path.join(path.dirname(dbPath), "backups");
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp =
  `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
  `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
// `VACUUM INTO` échoue si le fichier cible existe — on suffixe au lieu
// d'échouer (double run dans la même seconde).
let dest = path.join(dir, `halex-${stamp}.db`);
for (let n = 2; fs.existsSync(dest); n++) {
  dest = path.join(dir, `halex-${stamp}-${n - 1}.db`);
}

const src = new Database(dbPath);
try {
  fs.mkdirSync(dir, { recursive: true });
  // `VACUUM INTO` : le chemin cible est un LITTÉRAL SQL (pas de paramètre
  // liée) — on échappe les apostrophes par doublement (jamais dans ce nom).
  const destSql = dest.replace(/'/g, "''");
  src.exec(`VACUUM INTO '${destSql}'`);

  const backup = new Database(dest, { readonly: true });
  try {
    const integrity = String(backup.pragma("integrity_check", { simple: true }));
    if (integrity !== "ok") {
      console.error(`integrity_check : ${integrity}`);
      process.exit(1);
    }
    const tables = backup
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    const counts = {};
    for (const t of tables) {
      counts[t] = Number(backup.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n);
    }
    const size = fs.statSync(dest).size;
    console.log(`Backup : ${dest} (${Math.round(size / 1024)} Ko)`);
    console.log(`integrity_check : ok`);
    console.log(`tables : ${tables.map((t) => `${t}=${counts[t]}`).join(", ")}`);
  } finally {
    backup.close();
  }
} finally {
  src.close();
}
console.log(
  `Récupérer sur l'hôte (Docker) : docker compose cp halex:${dest} <dossier-hôte>/`,
);
