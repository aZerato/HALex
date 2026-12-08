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
  base: "/",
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
