/**
 * Client API local (Zone 1 — 127.0.0.1 uniquement).
 * Jamais de secret dans les réponses : les credentials reviennent masqués.
 */

export class ApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // `content-type: application/json` UNIQUEMENT s'il y a un corps : un corps
  // vide + content-type fait échouer le parseur Fastify (400
  // FST_ERR_CTP_EMPTY_JSON_BODY), notamment sur les DELETE.
  //
  // Le chemin est RELATIF (pas de « / » préfixe) : résolu contre l'URL de
  // la page. L'app est « à la racine » derrière Caddy (qui retire le
  // préfixe /halex) — le MÊME bundle marche à / (LAN direct) et /halex/
  // (via Caddy). Cf. Caddyfile.
  const hasBody = typeof init?.body === "string";
  const res = await fetch(path.replace(/^\//, ""), {
    ...init,
    headers: hasBody ? { "content-type": "application/json" } : {},
  });
  if (!res.ok) {
    let message = `Erreur ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      message = body.error ?? body.message ?? message;
    } catch {
      /* pas de corps JSON */
    }
    throw new ApiError(message, res.status);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  get: <T,>(path: string) => request<T>(path),
  post: <T,>(path: string, body: unknown) =>
    request<T>(path, { method: "POST", body: JSON.stringify(body) }),
  patch: <T,>(path: string, body: unknown) =>
    request<T>(path, { method: "PATCH", body: JSON.stringify(body) }),
  del: <T,>(path: string) => request<T>(path, { method: "DELETE" }),
  /**
   * Login coach (mot de passe + code TOTP si MFA active). Lève `ApiError`
   * avec le message serveur en cas de 4xx/5xx.
   */
  login: (password: string, totp?: string) =>
    request<void>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ password, totp: totp ?? "" }),
    }),
  logout: () => request<void>("/api/v1/auth/logout", { method: "POST" }),
};

export type ConnectorInfo = {
  id: string;
  label: string;
  authSchema: { name: string; label: string; type: "password" | "text" | "apiKey"; required: boolean }[];
  /** Brouillon actif pour cette source (clé d'activation par connecteur). */
  mockActive?: boolean;
};

export type ConnectionRow = {
  id: string;
  source: string;
  label: string;
  last_sync_at: number | null;
  last_sync_error: string | null;
  created_at: number;
  /** Connexion en brouillon (fausse API en mémoire) — distincte des officielles. */
  mock?: boolean;
};

export type AthleteRow = {
  id: string;
  real_name: string;
  alias: string;
  opaque_code: string;
  coach_notes: string | null;
  linked: string; // JSON string [{source}]
  linked_accounts: string; // JSON string [{source, name}]
};

export type FieldState = {
  source: string;
  fieldKey: string;
  label: string;
  category: "workouts" | "metrics" | "comments";
  classification: "hard_blocked" | "sensitive_hidden_by_default" | "standard";
  riskNote?: string;
  isExposed: 0 | 1;
  effectiveScope: "global" | "athlete";
};
