import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * UI Coach HALex — React + Vite + Tailwind.
 * Build : `src/web/ui/dist`, servie localement par Fastify (pas de CDN,
 * polices auto-hébergées via @fontsource).
 */
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss()],
  // `./` = assets émis en RELATIF (`./assets/…`) : le même build fonctionne
  // n'importe où — à la racine (LAN direct) ou sous un préfixe Caddy
  // (`/halex/`, cf. Caddyfile). Pas de `base: "/halex/"` durcie : le
  // préfixe est une affaire de déploiement (Caddy), pas de l'image.
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3400",
      "/mcp": "http://127.0.0.1:3400",
    },
  },
});
