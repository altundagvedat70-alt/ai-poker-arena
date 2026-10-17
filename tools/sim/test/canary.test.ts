import { describe, expect, it, vi } from "vitest";

/*
 * Sabotage test: a projector that leaks must be caught. The spectator view is
 * replaced by one that always includes every hole card ("hole cam" ignoring
 * the rules); the canary has to report it.
 */
vi.mock("@arena/projector", async (importOriginal) => {
  const real = await importOriginal<typeof import("@arena/projector")>();
  return {
    ...real,
    projectForSpectator: (src: Parameters<typeof real.projectForSpectator>[0], viewer: Parameters<typeof real.projectForSpectator>[1]) => ({
      ...real.projectForSpectator(src, viewer),
      holeCam: src.seats.filter((s) => s.holeCards).map((s) => ({ seat: s.seat, cards: s.holeCards })),
    }),
  };
});

const { runSimulation } = await import("../src/simulate");

describe("leak canary", () => {
  it("detects a projector that leaks hole cards to spectators", () => {
    const report = runSimulation({ hands: 30, seed: 3, humans: 0, holeCamAllowed: false });
    expect(report.leaks.length).toBeGreaterThan(0);
    expect(report.leaks[0]).toMatch(/^spectator/);
  });
});
