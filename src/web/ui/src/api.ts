import { t } from "./i18n";

/**
 * Client API local (Zone 1 — 127.0.0.1 uniquement).
 * Jamais de secret dans les réponses : les credentials reviennent masqués.
 *
 * MULTI-COACH : le login est `username + mot de passe + TOTP` ; les routes
 * `/api/v1/admin/*` sont réservées à la session admin (403 sinon).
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
    let message = t("api.error", { status: String(res.status) });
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
   * Login coach : username + mot de passe + code TOTP (le champ est TOUJOURS
   * envoyé — ignoré côté serveur si le compte n'a pas de MFA). Lève
   * `ApiError` avec le message serveur en cas de 4xx/5xx.
   */
  login: (username: string, password: string, totp?: string) =>
    request<void>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, totp: totp ?? "" }),
    }),
  logout: () => request<void>("/api/v1/auth/logout", { method: "POST" }),
  /** Profil de la session courante (role, MFA, clé MCP). */
  me: () => request<Me>("/api/v1/auth/me"),
  /** Auto-service « Ma sécurité » : changement de mot de passe. */
  changePassword: (current: string, next: string) =>
    request<void>("/api/v1/auth/password", { method: "POST", body: JSON.stringify({ current, next }) }),
  /** Auto-service : activation/ré-enrôlement MFA (secret retourné UNE FOIS). */
  enableMfa: () =>
    request<{ ok: boolean; totpSecret: string; totpUri: string }>("/api/v1/auth/mfa", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  /** Auto-service : réinitialisation de SA clé MCP (retournée UNE FOIS). */
  resetMcpKey: () =>
    request<{ ok: boolean; mcpApiKey: string }>("/api/v1/auth/mcp-key", { method: "POST", body: JSON.stringify({}) }),
  /** Administration (session admin uniquement). */
  admin: {
    list: () => request<CoachView[]>("/api/v1/admin/coaches"),
    /** Création : la clé MCP + le secret TOTP sont retournés UNE SEULE FOIS. */
    create: (body: { username: string; display_name: string; password: string; is_admin?: boolean; mfa_required?: boolean }) =>
      request<CreatedCoach>("/api/v1/admin/coaches", { method: "POST", body: JSON.stringify(body) }),
    resetMcpKey: (id: string) =>
      request<{ mcpApiKey: string }>(`/api/v1/admin/coaches/${id}/mcp-key`, { method: "POST", body: JSON.stringify({}) }),
    resetTotp: (id: string) =>
      request<{ totpSecret: string; totpUri: string }>(`/api/v1/admin/coaches/${id}/totp`, { method: "POST", body: JSON.stringify({}) }),
    resetPassword: (id: string, next: string) =>
      request<void>(`/api/v1/admin/coaches/${id}/password`, { method: "POST", body: JSON.stringify({ next }) }),
    setActive: (id: string, isActive: boolean) =>
      request<void>(`/api/v1/admin/coaches/${id}/active`, { method: "POST", body: JSON.stringify({ is_active: isActive }) }),
    remove: (id: string) => request<void>(`/api/v1/admin/coaches/${id}`, { method: "DELETE" }),
  },
};

export type Me = {
  username: string;
  isAdmin: boolean;
  /** Le login exige-t-il le code TOTP ? */
  mfaRequired: boolean;
  /** Une clé MCP est-elle posée ? */
  hasMcpKey: boolean;
  /** Horodatage de la clé MCP courante (null si aucune). */
  mcpKeyCreatedAt: number | null;
};

export type CoachView = {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  isActive: boolean;
  mfaRequired: boolean;
  hasMcpKey: boolean;
  mcpKeyCreatedAt: number | null;
  /** Compteurs : la CHARGE du coach (jamais ses données). */
  athleteCount: number;
  connectionCount: number;
};

export type CreatedCoach = {
  coach: CoachView;
  /** Plaintext, jamais re-téléchargeable — affiché UNE SEULE FOIS. */
  mcpApiKey: string;
  totpSecret?: string;
  totpUri?: string;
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
  linked_accounts: string; // JSON string [{source, name, id, last_check_at, last_check_ok}]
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
