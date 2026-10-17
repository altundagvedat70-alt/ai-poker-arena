import { describe, expect, it } from "vitest";
import { runSimulation } from "../src/simulate";

describe("headless simulation", () => {
  it("plays 2,000 hands with humans coming and going: no leaks, no chip drift", () => {
    for (const holeCamAllowed of [false, true]) {
      const report = runSimulation({ hands: 1_000, seed: holeCamAllowed ? 11 : 12, humans: 3, holeCamAllowed });
      expect(report.hands).toBe(1_000);
      expect(report.leaks).toEqual([]);
      expect(report.integrityViolations).toBe(0);
      expect(report.humanHands).toBeGreaterThan(100);
      expect(report.timeouts).toBeGreaterThan(0);
    }
  });

  it("is deterministic for a fixed seed", () => {
    const a = runSimulation({ hands: 200, seed: 5, humans: 2, holeCamAllowed: true });
    const b = runSimulation({ hands: 200, seed: 5, humans: 2, holeCamAllowed: true });
    const c = runSimulation({ hands: 200, seed: 6, humans: 2, holeCamAllowed: true });
    expect(a.digest).toBe(b.digest);
    expect(a.digest).not.toBe(c.digest);
  });
});
