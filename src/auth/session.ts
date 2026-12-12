import { randomBytes } from "node:crypto";

/**
 * Sessions UI — en mémoire, à expiration GLISSANTE (12 h par défaut).
 *
 * Non persistée : un redémarrage du processus invalidate les sessions
 * (tout le monde se reconnecte) — assumé, et sans fuite d'état dans le
 * volume.
 *
 * MULTI-COACH : chaque session porte le `SessionData` du coach connecté
 * (`coachId`, `isAdmin`, `username`) — c'est l'autorité du scoping. Pas de
 * PII au-delà du `coachId` dans le token lui-même (un aléa de 256 bits).
 */

export interface SessionData {
  coachId: string;
  isAdmin: boolean;
  username: string;
}

export class SessionStore {
  private readonly map = new Map<string, { exp: number; data: SessionData }>(); // token → { exp, data }

  constructor(
    private readonly ttlMs: number = 12 * 3600 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Crée une session pour `data`, retourne le token (à poser dans le cookie). */
  create(data: SessionData): string {
    this.prune();
    const token = randomBytes(32).toString("hex");
    this.map.set(token, { exp: this.now() + this.ttlMs, data });
    return token;
  }

  /** Valide (et prolonge) une session ; `null` si absente/expirée. */
  validate(token: string | undefined | null): SessionData | null {
    if (!token) return null;
    const entry = this.map.get(token);
    if (!entry) return null;
    if (this.now() > entry.exp) {
      this.map.delete(token);
      return null;
    }
    entry.exp = this.now() + this.ttlMs;
    return entry.data;
  }

  /** Détruit une session (logout). */
  destroy(token: string): void {
    this.map.delete(token);
  }

  /** Plafond : au-delà de 4096 sessions, les plus anciennes partent. */
  private prune(): void {
    if (this.map.size <= 4096) return;
    const it = this.map.keys();
    for (let i = 0; i < this.map.size - 4096; i++) {
      this.map.delete(it.next().value as string);
    }
  }
}
