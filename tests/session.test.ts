import { describe, it, expect } from "vitest";
import { SessionStore } from "../src/auth/session.js";

describe("sessions UI (en mémoire, glissantes)", () => {
  it("crée / valide / détruit", () => {
    const s = new SessionStore();
    const t = s.create();
    expect(s.validate(t)).toBe(true);
    expect(s.validate("autre")).toBe(false);
    expect(s.validate(undefined)).toBe(false);
    expect(s.validate(null)).toBe(false);
    s.destroy(t);
    expect(s.validate(t)).toBe(false);
  });

  it("expire au TTL et glisse à chaque validation", () => {
    let now = 0;
    const s = new SessionStore(1000, () => now); // TTL 1000 ms, horloge pilotée
    const t = s.create(); // expire à 1000
    now = 600;
    expect(s.validate(t)).toBe(true); // → prolongée à 1600
    now = 1500;
    expect(s.validate(t)).toBe(true); // → prolongée à 2500
    now = 2600;
    expect(s.validate(t)).toBe(false);
  });

  it("plafond : au-delà de 4096, la plus ancienne sort", () => {
    const s = new SessionStore();
    const first = s.create();
    for (let i = 0; i < 4097; i++) s.create();
    expect(s.validate(first)).toBe(false);
  });
});
