import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";
import type { TableLease } from "../server/ownership";
import { blockSeed, canonical, digest, verifyManifest, rotationsPerBlock, type ExperimentManifest, type TrialPlan } from "./plan";
import type { TrialResult } from "./result";

interface Sealed { iv: string; tag: string; ciphertext: string }
function seedKey(key: string): Buffer {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("BENCHMARK_SEED_KEY must be a private 256-bit hex key");
  return Buffer.from(key, "hex");
}
function seal(master: string, key: string, id: string): Sealed {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", seedKey(key), iv);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([cipher.update(master, "utf8"), cipher.final()]).toString("hex");
  return { iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), ciphertext };
}
function unseal(value: Sealed, key: string, id: string): string {
  try {
    const cipher = createDecipheriv("aes-256-gcm", seedKey(key), Buffer.from(value.iv, "hex"));
    cipher.setAAD(Buffer.from(id)); cipher.setAuthTag(Buffer.from(value.tag, "hex"));
    return Buffer.concat([cipher.update(Buffer.from(value.ciphertext, "hex")), cipher.final()]).toString("utf8");
  } catch { throw new Error("Private experiment seed unavailable; execution refused"); }
}

export class ExperimentStore {
  constructor(readonly db: ArenaDb) {}

  async create(manifest: ExperimentManifest, master: string, key: string): Promise<void> {
    verifyManifest(manifest, master);
    const encrypted = seal(master, key, manifest.id);
    await this.db.transaction(async tx => {
      await tx.insert(schema.benchmarkExperiments).values({ id: manifest.id, manifest, manifestHash: digest(manifest), encryptedMaster: encrypted }).onConflictDoNothing();
      const [stored] = await tx.select().from(schema.benchmarkExperiments).where(eq(schema.benchmarkExperiments.id, manifest.id));
      if (!stored || stored.manifestHash !== digest(manifest) || unseal(stored.encryptedMaster as Sealed, key, manifest.id) !== master) throw new Error("Conflicting experiment, reused budget authorization, or seed key");
      // Bound statement parameter counts even for a large predeclared schedule.
      for (let i=0; i<manifest.schedule.length; i+=500) await tx.insert(schema.benchmarkTrials).values(manifest.schedule.slice(i,i+500).map(t => ({ experimentId: manifest.id, trialIndex: t.index, blockNo: t.block, tableId: t.tableId }))).onConflictDoNothing();
    });
  }

  async manifest(id: string): Promise<Readonly<ExperimentManifest>> {
    const [r] = await this.db.select({ manifest: schema.benchmarkExperiments.manifest, hash: schema.benchmarkExperiments.manifestHash }).from(schema.benchmarkExperiments).where(eq(schema.benchmarkExperiments.id, id));
    if (!r || r.hash !== digest(r.manifest)) throw new Error("Experiment missing or manifest integrity failed");
    return r.manifest as ExperimentManifest;
  }

  /** Coordinator only. Neither DB access nor this key is ever passed to an agent. */
  async unlock(id: string, key: string): Promise<{ manifest: Readonly<ExperimentManifest>; master: string }> {
    const [r] = await this.db.select().from(schema.benchmarkExperiments).where(eq(schema.benchmarkExperiments.id, id));
    if (!r || r.manifestHash !== digest(r.manifest)) throw new Error("Experiment missing or manifest integrity failed");
    const master = unseal(r.encryptedMaster as Sealed, key, id);
    return { manifest: verifyManifest(r.manifest, master), master };
  }

  async claim(id: string, lease: TableLease, index?:number): Promise<TrialPlan | null> {
    if (lease.key !== `benchmark:${id}`) throw new Error("Wrong experiment ownership key");
    const manifest = await this.manifest(id);
    return this.db.transaction(async tx => {
      await lease.guard(tx);
      const { rows } = await tx.execute<{ trial_index: number }>(sql`SELECT trial_index FROM benchmark_trials WHERE experiment_id=${id} AND status='pending' AND (${index??null}::integer IS NULL OR trial_index=${index??null}) ORDER BY trial_index LIMIT 1 FOR UPDATE`);
      const row = rows[0]; if (!row) return null;
      await tx.execute(sql`UPDATE benchmark_trials SET status='running',owner_id=${lease.ownerId},epoch=${lease.state.epoch} WHERE experiment_id=${id} AND trial_index=${row.trial_index}`);
      return manifest.schedule[row.trial_index]!;
    });
  }

  async bindBudget(id: string, index: number, session: string, lease: TableLease): Promise<void> {
    await this.db.transaction(async tx => {
      await lease.guard(tx);
      const r = await tx.execute(sql`UPDATE benchmark_trials t SET budget_session_id=${session} FROM budget_sessions s
        WHERE t.experiment_id=${id} AND t.trial_index=${index} AND t.status='running' AND t.owner_id=${lease.ownerId} AND t.epoch=${lease.state.epoch}
          AND s.id=${session} AND s.experiment_id=t.experiment_id AND s.owner_id=t.owner_id AND s.epoch=t.epoch RETURNING t.trial_index`);
      if (!r.rows.length) throw new Error("Trial budget binding rejected");
    });
  }

  /** Terminal records are immutable. An identical publication can safely be retried. */
  async finish(id: string, index: number, result: TrialResult, lease: TableLease): Promise<void> {
    const hash = digest(result);
    const count=rotationsPerBlock(await this.manifest(id));
    await this.db.transaction(async tx => {
      await lease.guard(tx);
      await tx.execute(sql`SELECT id FROM benchmark_experiments WHERE id=${id} FOR UPDATE`);
      const { rows } = await tx.execute<{ status: string; result_hash: string; owner_id: string; epoch: number; budget_session_id: string | null; table_id: string }>(sql`SELECT * FROM benchmark_trials WHERE experiment_id=${id} AND trial_index=${index} FOR UPDATE`);
      const r = rows[0]; if (!r) throw new Error("Unknown experiment trial");
      if (["complete", "invalid"].includes(r.status)) {
        if (r.result_hash === hash) return;
        throw new Error("Conflicting result; immutable trial was not changed");
      }
      if (r.status !== "running" || r.owner_id !== lease.ownerId || r.epoch !== lease.state.epoch || lease.key !== `benchmark:${id}`) throw new Error("Trial ownership changed");
      if (result.status === "complete") {
        const verified = await tx.execute(sql`SELECT 1 FROM arena_tables a JOIN budget_sessions s ON s.id=${r.budget_session_id} WHERE a.id=${r.table_id} AND a.recording_status='valid' AND s.closed
          AND NOT EXISTS (SELECT 1 FROM budget_requests WHERE session_id=s.id AND settled_nano IS NULL)`);
        if (!verified.rows.length || result.handId !== `${r.table_id}/hand`) throw new Error("Trial recording/accounting incomplete");
      }
      await tx.execute(sql`UPDATE benchmark_trials SET status=${result.status},result=${canonical(result)}::jsonb,result_hash=${hash} WHERE experiment_id=${id} AND trial_index=${index}`);
      // Certify only this new block, only after all six rotations pass strict-v1.
      // Historical decisions and other experiments are never reclassified.
      await tx.execute(sql`UPDATE ai_decisions SET rated=true WHERE hand_id IN (
        SELECT h.id FROM hands h JOIN benchmark_trials b ON b.table_id=h.table_id
        WHERE b.experiment_id=${id} AND b.block_no=(SELECT block_no FROM benchmark_trials WHERE experiment_id=${id} AND trial_index=${index})
          AND (SELECT count(*) FROM benchmark_trials x WHERE x.experiment_id=b.experiment_id AND x.block_no=b.block_no AND x.status='complete' AND x.result->>'rated'='true')=${count})`);
    });
  }

  /** After fenced accounting/hand recovery, never rerun a possibly dispatched trial. */
  async recover(id: string, lease: TableLease): Promise<number> {
    return this.db.transaction(async tx => {
      await lease.guard(tx);
      if (lease.key !== `benchmark:${id}`) throw new Error("Wrong experiment ownership key");
      const { rows } = await tx.execute<{ trial_index: number; table_id: string }>(sql`SELECT trial_index,table_id FROM benchmark_trials WHERE experiment_id=${id} AND status='running' AND NOT (owner_id=${lease.ownerId} AND epoch=${lease.state.epoch}) FOR UPDATE`);
      for (const t of rows) {
        const result: TrialResult = { version: 1, status: "invalid", handId: `${t.table_id}/hand`, rated: false, reasons: ["interrupted-trial"], participants: [], decisions: [] };
        await tx.execute(sql`UPDATE benchmark_trials SET status='invalid',result=${canonical(result)}::jsonb,result_hash=${digest(result)} WHERE experiment_id=${id} AND trial_index=${t.trial_index}`);
        await tx.execute(sql`UPDATE arena_tables SET recording_status='invalid',invalid_reason='interrupted benchmark trial' WHERE id=${t.table_id}`);
        await tx.execute(sql`UPDATE ai_decisions SET rated=false WHERE hand_id IN (SELECT id FROM hands WHERE table_id=${t.table_id})`);
      }
      return rows.length;
    });
  }

  async results(id: string): Promise<{ index: number; block: number; status: string; result: TrialResult | null }[]> {
    const rows = await this.db.select().from(schema.benchmarkTrials).where(eq(schema.benchmarkTrials.experimentId, id));
    for (const r of rows) if (r.result && r.resultHash !== digest(r.result)) throw new Error("Result integrity failed");
    return rows.sort((a,b) => a.trialIndex-b.trialIndex).map(r => ({ index: r.trialIndex, block: r.blockNo, status: r.status, result: r.result as TrialResult | null }));
  }

  async revealBlock(id: string, block: number, key: string): Promise<{ seed: string; trials: TrialPlan[] }> {
    const { manifest, master } = await this.unlock(id, key);
    const trials = manifest.schedule.filter(t => t.block === block);
    const results = (await this.results(id)).filter(t => t.block === block);
    const count=rotationsPerBlock(manifest);
    if (trials.length !== count || results.length !== count || results.some(t => !["complete", "invalid"].includes(t.status))) throw new Error("Comparison block is not complete; seed withheld");
    return { seed: blockSeed(master, block, id), trials };
  }

  async retire(id:string,indices:number[],reason:string,lease:TableLease):Promise<void> {
    const m=await this.manifest(id);if(!m.config.championship)throw new Error("Only championship plans can retire unused slots");
    // Retire long schedules in bounded transactions so ownership heartbeats are not
    // blocked behind a single match's thousands of unused slots.
    for(let offset=0;offset<indices.length;offset+=100)await this.db.transaction(async tx=>{
      await lease.guard(tx);if(lease.key!==`benchmark:${id}`)throw new Error("Wrong experiment ownership key");
      for(const index of indices.slice(offset,offset+100)) {
        const t=m.schedule[index];if(!t)throw new Error("Unknown planned slot");
        const result:TrialResult={version:1,status:"invalid",handId:t.handId,rated:false,reasons:[`not-played:${reason}`],participants:[],decisions:[]};
        await tx.execute(sql`UPDATE benchmark_trials SET status='invalid',result=${canonical(result)}::jsonb,result_hash=${digest(result)} WHERE experiment_id=${id} AND trial_index=${index} AND status='pending'`);
      }
      await lease.guard(tx);
    });
  }
}
