import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { resetMockDb } from "../src/mock-reset.js";

/**
 * Ré-initialisation de l'instance brouillon (`npm run mock:reset`) :
 * l'instance brouillon est un artefact de dev — on la remet à zéro au
 * besoin ; l'instance réelle n'est jamais touchée.
 */
describe("mock-reset (ré-initialisation de l'instance brouillon)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "halex-reset-"));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("supprime la base brouillon — le prochain démarrage repart de zéro", () => {
    const p = path.join(tmp, "halex-mock.db");
    const { raw } = openDb(p);
    raw.close();
    expect(fs.existsSync(p)).toBe(true);
    expect(resetMockDb(p)).toBe("removed");
    expect(fs.existsSync(p)).toBe(false);
  });

  it("idempotente : base absente → « absent », pas d'erreur", () => {
    expect(resetMockDb(path.join(tmp, "absente.db"))).toBe("absent");
  });
});
