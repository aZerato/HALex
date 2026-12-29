import { z } from "zod";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Chargement & validation Zod de la configuration (`.env` + process.env).
 *
 * - `HALEX_MASTER_KEY` : clé secrète (32 octets hex/base64) pour le chiffrement
 *   AES-256-GCM des identifiants plateformes.
 * - `HALEX_DB_PATH` : chemin du fichier SQLite de l'instance RÉELLE
 *   (défaut `./data/halex.db`).
 * - `HALEX_MOCK_DB_PATH` : chemin du fichier SQLite de l'instance BROUILLON
 *   dédiée (défaut `./data/halex-mock.db`) — utilisée quand au moins une
 *   clé de brouillon est ON (voir `selectDbPath`).
 * - `HALEX_PORT` : port HTTP de l'UI Coach & API locale (défaut 3400).
 * - `HALEX_HOST` : bind par défaut `127.0.0.1` (auto-hébergement locale).
 * - `HALEX_MCP_HTTP_ENABLED` : expose-t-on `/mcp` en Streamable HTTP ?
 * - `HALEX_MOCK_NOLIO` / `HALEX_MOCK_TRAINHEROIC` / `HALEX_MOCK_GARMIN` :
 *   clés d'activation INDÉPENDANTE du brouillon par connecteur (fausse API
 *   en mémoire, zéro réseau) — pour développer/tester sans compte réel.
 * - Bootstrap multi-coach (1er lancement UNIQUEMENT) :
 *   - `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` : le 1er ADMIN
 *     (gère les coachs, aucune donnée à lui). REQUIS pour bootstrapper.
 * - `HALEX_MCP_COACH` (optionnel) : username du coach que le MCP STDIO
 *   représente (absent + 1 coach actif ⇒ implicite ; absent + plusieurs ⇒
 *   refus de démarrage). Sans effet sur le MCP HTTP.
 * - `HALEX_TRUST_PROXY` : `true` quand Caddy (reverse proxy TLS) est devant
 *   l'app — `req.ip` lit `X-Forwarded-For` (rate-limiter du login).
 */

const envSchema = z.object({
  HALEX_MASTER_KEY: z.string().optional(),
  HALEX_DB_PATH: z.string().min(1).default("./data/halex.db"),
  HALEX_MOCK_DB_PATH: z.string().min(1).default("./data/halex-mock.db"),
  HALEX_PORT: z.coerce.number().int().min(1).max(65535).default(3400),
  HALEX_HOST: z.string().default("127.0.0.1"),
  HALEX_MCP_HTTP_ENABLED: z
    .enum(["true", "false"])
    .default("false"),
  HALEX_MOCK_NOLIO: z.enum(["true", "false"]).default("false"),
  HALEX_MOCK_TRAINHEROIC: z.enum(["true", "false"]).default("false"),
  HALEX_MOCK_GARMIN: z.enum(["true", "false"]).default("false"),
  HALEX_MOCK_QUICKCOACH: z.enum(["true", "false"]).default("false"),
  // --- Bootstrap multi-coach (uniquement au 1er lancement) --------------
  //   Le 1er ADMIN (gère les coachs, aucune donnée à lui) :
  HALEX_ADMIN_USERNAME: z.string().min(1).optional(),
  HALEX_ADMIN_PASSWORD: z.string().min(1).optional(),
  //   MCP STDIO : quel coach le processus STDIO représente ? (username)
  HALEX_MCP_COACH: z.string().min(1).optional(),
  HALEX_TRUST_PROXY: z.enum(["true", "false"]).default("false"),
});

export interface Config {
  masterKey: string;
  /** Instance réelle (données de production). */
  dbPath: string;
  /** Instance brouillon dédiée (sandbox de dev/tests). */
  mockDbPath: string;
  port: number;
  host: string;
  mcpHttpEnabled: boolean;
  /**
   * Brouillon PAR CONNECTEUR (clé d'activation indépendante par source).
   * `loadConfig` le calcule ; une app test peut l'omettre (les connecteurs
   * lisent l'environnement via `isMockSource`).
   */
  mock?: { nolio: boolean; trainheroic: boolean; garmin: boolean; quickcoach: boolean };
  /**
   * Bootstrap multi-coach — UNIQUEMENT au 1er lancement (base vide).
   *  - `adminUser`/`adminPass` : le 1er ADMIN (gère les coachs, aucune
   *    donnée à lui). REQUIS pour bootstrapper.
   */
  bootstrap?: {
    adminUser?: string;
    adminPass?: string;
  };
  /**
   * MCP STDIO : le username du coach que le processus STDIO représente
   * (`HALEX_MCP_COACH`). Absent + exactement 1 coach actif ⇒ implicite ;
   * absent + plusieurs ⇒ refus de démarrage. Sans effet sur le MCP HTTP.
   */
  mcpStdioCoach?: string;
  /**
   * L'app est-elle derrière un reverse proxy (Caddy) ? Si `true`, Fastify
   * lit `X-Forwarded-For` pour `req.ip` (le rate-limiter du login voit le
   * VRAI client, pas l'IP du proxy). Posé par le compose quand Caddy est
   * devant ; sans effet hors proxy (l'en-tête est simplement absent).
   */
  trustProxy?: boolean;
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function assertUsableMasterKey(key: string): void {
  if (/^[0-9a-fA-F]{64}$/.test(key)) return; // 32 octets hex
  const b64 = Buffer.from(key, "base64");
  if (b64.length === 32 && b64.toString("base64") === key.trim()) return; // 32 octets base64
  throw new Error(
    "HALEX_MASTER_KEY invalide : attendue une clé de 32 octets, encodée en hex (64 caractères) ou base64.",
  );
}

/**
 * Charge `.env` (sans écraser les variables déjà présentes dans l'environnement),
 * valide avec Zod et bootstrape une clé aléatoire si aucune n'est fournie.
 */
export function loadConfig(cwd: string = process.cwd()): Config {
  const envFile = path.join(cwd, ".env");
  if (fs.existsSync(envFile)) {
    for (const [k, v] of Object.entries(parseEnvFile(envFile))) {
      process.env[k] ??= v;
    }
  }

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(env)"} : ${i.message}`)
      .join(" — ");
    throw new Error(`Configuration invalide : ${issues}`);
  }

  const env = parsed.data;
  let masterKey = env.HALEX_MASTER_KEY;
  if (!masterKey) {
    // Clé absente : bootstrap aléatoire écrit dans `.env` du cwd. En
    // container, le cwd (`/app`) est root-owned et non-écrivable : un
    // `HALEX_MASTER_KEY` manquant DOIT être un message clair, pas un
    // EACCES opaque.
    masterKey = crypto.randomBytes(32).toString("hex");
    try {
      const lines = [
        "# HALex — configuration locale",
        `HALEX_MASTER_KEY=${masterKey}`,
        `HALEX_DB_PATH=${env.HALEX_DB_PATH}`,
        `HALEX_MOCK_DB_PATH=${env.HALEX_MOCK_DB_PATH}`,
        `HALEX_PORT=${env.HALEX_PORT}`,
        `HALEX_HOST=${env.HALEX_HOST}`,
        `HALEX_MCP_HTTP_ENABLED=${env.HALEX_MCP_HTTP_ENABLED}`,
        `HALEX_MOCK_NOLIO=${env.HALEX_MOCK_NOLIO}`,
        `HALEX_MOCK_TRAINHEROIC=${env.HALEX_MOCK_TRAINHEROIC}`,
        `HALEX_MOCK_GARMIN=${env.HALEX_MOCK_GARMIN}`,
        `HALEX_MOCK_QUICKCOACH=${env.HALEX_MOCK_QUICKCOACH}`,
        "",
        "# --- Bootstrap multi-coach (1er lancement UNIQUEMENT) --------------",
        "# Le 1er ADMIN (gère les coachs — aucune donnée à lui) :",
        "#HALEX_ADMIN_USERNAME=",
        "#HALEX_ADMIN_PASSWORD=",
        "# MCP STDIO : le username du coach que le processus STDIO représente",
        "#HALEX_MCP_COACH=",
        "# Reverse proxy (Caddy) devant l'app :",
        "#HALEX_TRUST_PROXY=true",
        "",
      ];
      fs.writeFileSync(envFile, lines.join("\n"), { mode: 0o600 });
      process.stderr.write(
        `[halex] HALEX_MASTER_KEY absent : une clé aléatoire a été générée et écrite dans ${envFile}. Ne la partagez jamais.\n`,
      );
    } catch {
      throw new Error(
        `HALEX_MASTER_KEY absente et \`${envFile}\` non-écrivable (processus non-root en container ?) : ` +
          "fournissez HALEX_MASTER_KEY (32 octets hex/base64) dans l'environnement — " +
          "ex. `docker run -e HALEX_MASTER_KEY=<clé> …` ou l'`env_file: .env` du compose.",
      );
    }
  }
  assertUsableMasterKey(masterKey);

  return {
    masterKey,
    dbPath: env.HALEX_DB_PATH,
    mockDbPath: env.HALEX_MOCK_DB_PATH,
    port: env.HALEX_PORT,
    host: env.HALEX_HOST,
    mcpHttpEnabled: env.HALEX_MCP_HTTP_ENABLED === "true",
    bootstrap: {
      adminUser: env.HALEX_ADMIN_USERNAME,
      adminPass: env.HALEX_ADMIN_PASSWORD,
    },
    mcpStdioCoach: env.HALEX_MCP_COACH,
    trustProxy: env.HALEX_TRUST_PROXY === "true",
    mock: {
      nolio: env.HALEX_MOCK_NOLIO === "true",
      trainheroic: env.HALEX_MOCK_TRAINHEROIC === "true",
      garmin: env.HALEX_MOCK_GARMIN === "true",
      quickcoach: env.HALEX_MOCK_QUICKCOACH === "true",
    },
  };
}

/**
 * Le mode brouillon est-il actif pour cette session (au moins une clé ON) ?
 * C'est LE sélecteur des deux instances : il décide de la base ouverte par
 * l'app web ET le MCP (pas de lecture sur la « mauvaise » instance).
 */
export function mockModeOf(config: Pick<Config, "mock">): boolean {
  return (config.mock?.nolio ?? false) || (config.mock?.trainheroic ?? false) || (config.mock?.garmin ?? false) || (config.mock?.quickcoach ?? false);
}

/**
 * Sélecteur d'instance : au moins une clé brouillon ON ⇒ l'instance
 * brouillon dédiée (sandbox `HALEX_MOCK_DB_PATH`) ; sinon l'instance réelle
 * (`HALEX_DB_PATH`).
 *
 * Le choix est PAR APP RUN (et non par source) : la couche identité (fiches
 * ATH-XXX, liens, politiques de champs) est transverse aux sources — une
 * fiche liée sur les deux plateformes ne peut pas vivre dans deux bases.
 * Pendant une session brouillon, TOUT ce qui est fait (y compris une
 * connexion « officielle » d'une source éteinte) est stocké dans
 * l'instance brouillon : l'instance réelle n'est jamais pollué.
 */
export function selectDbPath(config: Pick<Config, "dbPath" | "mockDbPath" | "mock">): string {
  return mockModeOf(config) ? config.mockDbPath : config.dbPath;
}
