import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runDifferential } from "../src/differential";

function hasUv(): boolean {
  try {
    execFileSync("uv", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/*
 * CI-sized run of the PokerKit differential. The acceptance gate runs the
 * full size with `pnpm oracle --hands 30000 --seed <n>`.
 */
describe.skipIf(!hasUv())("PokerKit differential", () => {
  it("agrees on legal amounts and final stacks for 3,000 random hands", async () => {
    const seed = Number(process.env.ORACLE_SEED ?? Date.now() % 100_000);
    const report = await runDifferential(3_000, seed);
    // The seed is in the message so any failure can be reproduced with ORACLE_SEED.
    expect(report.mismatches.map((m) => `seed ${seed} ${m.id}: ${m.what} ${JSON.stringify(m.hand)}`)).toEqual([]);
    expect(report.compared).toBeGreaterThan(2_500);
  });
});
