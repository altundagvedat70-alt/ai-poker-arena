import { createHmac } from "node:crypto";
import { canonical, digest, ExperimentConfigSchema, type ExperimentConfig } from "@arena/ai";
import { seedCommitment } from "@arena/engine-adapter";
export { canonical, digest, ExperimentConfigSchema, type ExperimentConfig };

export interface TrialPlan { index: number; block: number; rotation: number; tableId: string; handId: string; seats: string[]; commitment: string }
export interface ExperimentManifest { version: 1; id: string; config: ExperimentConfig; masterCommitment: string; design: "reset-stacks-cyclic-six-v1"; schedule: TrialPlan[] }

export function blockSeed(master: string, block: number, experimentContext: string): string {
  if (!/^[a-f0-9]{64}$/.test(master)) throw new Error("A private 256-bit master seed is required");
  return createHmac("sha256", Buffer.from(master, "hex")).update(`arena-benchmark-v1/${experimentContext}/block/${block}`).digest("hex");
}

/** No timestamps or generated IDs: the same config + private master yields the same plan. */
export function planExperiment(input: unknown, master: string): Readonly<ExperimentManifest> {
  blockSeed(master, 0, "validate");
  const config = ExperimentConfigSchema.parse(input);
  const masterCommitment = digest(["arena-benchmark-v1/master", master]);
  const design = "reset-stacks-cyclic-six-v1" as const;
  const id = `exp-${digest({ version: 1, config, masterCommitment, design })}`;
  const schedule = Array.from({ length: config.blocks * 6 }, (_, index) => {
    const block = Math.floor(index / 6), rotation = index % 6;
    const tableId = `${id}/trial/${index}`, handId = `${tableId}/hand`;
    return { index, block, rotation, tableId, handId, seats: config.agents.map((_, seat) => config.agents[(seat + rotation) % 6]!.id), commitment: seedCommitment(blockSeed(master, block,id), handId) };
  });
  return freeze({ version: 1, id, config, masterCommitment, design, schedule });
}

export function verifyManifest(value: unknown, master: string): Readonly<ExperimentManifest> {
  const m = value as ExperimentManifest;
  const expected = planExperiment(m.config, master);
  if (canonical(expected) !== canonical(m)) throw new Error("Manifest or seed commitment changed");
  return expected;
}

function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
