import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Réponses formatées pour les outils MCP (texte JSON ou texte d'erreur). */

export function json(v: unknown): CallToolResult {
  const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return { content: [{ type: "text", text }], isError: false };
}

export function err(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
