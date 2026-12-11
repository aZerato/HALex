import { randomBytes } from "node:crypto";

/**
 * Sessions UI Coach — en mémoire, à expiration GLISSANTE (12 h par défaut).
 *
 * Non persistée : un redémarrage du processus invalidate les sessions
 * (tout le monde se reconnecte) — assumé pour une app LAN, et sans fuite
 * d'état dans le volume. Pas de PII dans le token : un aléa de 256 bits.
 */
export class SessionStore {
  private readonly map = new Map<string, number>(); // token → expiration (ms)

  constructor(
    private readonly ttlMs: number = 12 * 3600 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Crée une session, retourne le token (à poser dans le cookie). */
  create(): string {
    this.prune();
    const token = randomBytes(32).toString("hex");
    this.map.set(token, this.now() + this.ttlMs);
    return token;
  }

  /** Valide (et prolonge) une session ; `false` si absente/expirée. */
  validate(token: string | undefined | null): boolean {
    if (!token) return false;
    const exp = this.map.get(token);
    if (exp === undefined) return false;
    if (this.now() > exp) {
      this.map.delete(token);
      return false;
    }
    this.map.set(token, this.now() + this.ttlMs);
    return true;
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
