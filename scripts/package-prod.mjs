#!/usr/bin/env node
/**
 * Préparation du package de déploiement (production).
 *
 * - Lit `HALEX_DEPLOY_HOST` dans `.env.prod` (le SEUL endroit où le domaine
 *   vit — jamais commité) ;
 * - génère le `Caddyfile` depuis `Caddyfile.template` (racine + package) ;
 * - assemble `dist/halex-prod/` : source + Dockerfile + compose + Caddyfile
 *   + README — PAS de `.env`, PAS de volume : ceux de l'hôte de déploiement
 *   restent tels quels (`HALEX_MASTER_KEY` inchangée — elle déchiffre les
 *   credentials).
 *
 * L'utilisateur recopie le package sur l'hôte de déploiement, puis :
 *   `docker compose up -d --build`
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Parseur `.env` minimal : `KEY=VALUE`, commentaires `#`, guiloms optionnels. */
function parseEnvFile(file) {
  const out = {};
  const text = readFileSync(file, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Copie récursive d'un dossier, SANS `node_modules` ni `dist` (Vite reconstruit). */
function copyDir(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      copyDir(path.join(src, entry.name), path.join(dest, entry.name));
    } else if (entry.isFile()) {
      copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
    }
  }
}

function countFiles(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
    else n++;
  }
  return n;
}

function main() {
  const envProd = path.join(ROOT, ".env.prod");
  if (!existsSync(envProd)) {
    console.error("`.env.prod` introuvable — copier `.env.prod.example` et poser `HALEX_DEPLOY_HOST` (le domaine public de déploiement).");
    process.exit(1);
  }
  const prod = parseEnvFile(envProd);
  const host = (prod.HALEX_DEPLOY_HOST ?? "").trim();
  if (!host || /\s|:\/\//.test(host)) {
    console.error(
      "HALEX_DEPLOY_HOST invalide dans .env.prod : « " +
        (prod.HALEX_DEPLOY_HOST ?? "") +
        " » — attendre un domaine nu (ex. mon-serveur.exemple.fr), sans « https:// », sans espace.",
    );
    process.exit(1);
  }

  const templatePath = path.join(ROOT, "Caddyfile.template");
  if (!existsSync(templatePath)) {
    console.error("Caddyfile.template introuvable.");
    process.exit(1);
  }
  const caddyfile = readFileSync(templatePath, "utf8").replaceAll("{{HALEX_DEPLOY_HOST}}", host);

  // 1. `Caddyfile` de la racine (pour un `docker compose` direct depuis le repo).
  writeFileSync(path.join(ROOT, "Caddyfile"), caddyfile);

  // 2. Package : `dist/halex-prod/` (purgé, reconstruit à chaque run).
  const outDir = path.join(ROOT, "dist", "halex-prod");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const topFiles = [".dockerignore", "package.json", "package-lock.json", "tsconfig.json", "Dockerfile", "docker-compose.yml", "README.md"];
  for (const f of topFiles) {
    const src = path.join(ROOT, f);
    if (!existsSync(src)) {
      console.error(`Fichier attendu manquant : ${f}`);
      process.exit(1);
    }
    copyFileSync(src, path.join(outDir, f));
  }
  copyDir(path.join(ROOT, "src"), path.join(outDir, "src"));

  // `scripts/` : embarqué dans l'image (ex. `backup-db.mjs` — `npm run
  // backup:db` / `docker compose exec halex node scripts/backup-db.mjs`).
  const scriptsSrc = path.join(ROOT, "scripts");
  if (!existsSync(scriptsSrc)) {
    console.error("Dossier `scripts/` manquant à la racine du repo.");
    process.exit(1);
  }
  copyDir(scriptsSrc, path.join(outDir, "scripts"));

  const srcFiles = countFiles(path.join(outDir, "src"));
  const scriptsFiles = countFiles(path.join(outDir, "scripts"));
  writeFileSync(path.join(outDir, "Caddyfile"), caddyfile);

  const installTxt = [
    "HALex — package de déploiement (production)",
    "==========================================",
    "",
    "Contenu : source + scripts + Dockerfile + docker-compose.yml + Caddyfile (généré)",
    "à partir de `.env.prod` (`HALEX_DEPLOY_HOST`) + README.",
    "PAS de `.env` ni de volume : ceux de l'hôte restent tels quels",
    "(`HALEX_MASTER_KEY` inchangée — elle déchiffre les credentials ;",
    "base purgée + même clé = redémarrage propre).",
    "",
    "Sur l'hôte de déploiement :",
    "  1. Copier le contenu de ce dossier dans le dossier du projet HALex",
    "     (remplacer les fichiers ; GARDER le `.env` existant).",
    "  2. docker compose up -d --build",
    "  3. La base (volume `halex_data`) n'est PAS modifiée : pas de migration.",
    "",
    "Entrées (le Caddyfile porte le domaine) :",
    `  https://${host}/halex/          → UI Coach + API`,
    `  https://${host}/halex/mcp      → MCP Streamable HTTP`,
    "",
  ].join("\n");
  writeFileSync(path.join(outDir, "INSTALL.txt"), installTxt);

  console.log("Package de déploiement prêt :");
  console.log(`  domaine (depuis .env.prod) : ${host}`);
  console.log(`  Caddyfile : généré (racine + ${path.join("dist", "halex-prod")})`);
  console.log(`  contenu : ${srcFiles} fichiers src/ + ${scriptsFiles} fichiers scripts/ + ${topFiles.length} fichiers racine + Caddyfile + INSTALL.txt`);
  console.log(`  PAS de : .env, .env.prod, volume, node_modules`);
  console.log("");
  console.log("Prochaine étape : copier `dist/halex-prod/` sur l'hôte de déploiement, puis `docker compose up -d --build`.");
}

main();
