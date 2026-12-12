import { describe, it, expect } from "vitest";
import { SessionStore, type SessionData } from "../src/auth/session.js";

const data = (id = "coach-1", isAdmin = false): SessionData => ({ coachId: id, isAdmin, username: `u-${id}` });

describe("sessions UI (en mémoire, glissantes, payload multi-coach)", () => {
  it("crée / valide / détruit — le payload coach est conservé", () => {
    const s = new SessionStore();
    const t = s.create({ coachId: "c1", isAdmin: true, username: "admin" });
    const d = s.validate(t);
    expect(d).not.toBeNull();
    expect(d?.coachId).toBe("c1");
    expect(d?.isAdmin).toBe(true);
    expect(s.validate("autre")).toBeNull();
    expect(s.validate(undefined)).toBeNull();
    expect(s.validate(null)).toBeNull();
    s.destroy(t);
    expect(s.validate(t)).toBeNull();
  });

  it("expire au TTL et glisse à chaque validation", () => {
    let now = 0;
    const s = new SessionStore(1000, () => now); // TTL 1000 ms, horloge pilotée
    const t = s.create(data()); // expire à 1000
    now = 600;
    expect(s.validate(t)).not.toBeNull(); // → prolongée à 1600
    now = 1500;
    expect(s.validate(t)).not.toBeNull(); // → prolongée à 2500
    now = 2600;
    expect(s.validate(t)).toBeNull();
  });

  it("plafond : au-delà de 4096, la plus ancienne sort", () => {
    const s = new SessionStore();
    const first = s.create(data("c-first"));
    for (let i = 0; i < 4097; i++) s.create(data(`c-${i}`));
    expect(s.validate(first)).toBeNull();
  });
});
