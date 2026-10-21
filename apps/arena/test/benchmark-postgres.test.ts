import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { connect, schema } from "@arena/db";
import { createTestDatabase, testDatabaseAvailable } from "@arena/db/testing";
import { planExperiment, digest } from "../src/benchmark/plan";
import { ExperimentStore } from "../src/benchmark/store";
import { runExperiment } from "../src/benchmark/runner";
import { experimentReport } from "../src/benchmark/statistics";
import { replayStoredHand } from "../src/recording/replay";
import { PostgresBudget } from "../src/accounting/PostgresBudget";
import { TableLease } from "../src/server/ownership";
import { handDetail, listHands } from "../src/server/history";
import { reviewRun, listReviewRuns } from "../src/server/review";
import { buildTrialResult } from "../src/benchmark/result";
import { HandRecorder } from "../src/recording/HandRecorder";
import { Harness } from "./helpers";
import { benchmarkConfig, MASTER, SEED_KEY } from "./benchmark-helpers";
import { agentIdentity } from "@arena/ai";

const available = await testDatabaseAvailable();
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });
describe.skipIf(!available)("benchmark experiments on disposable PostgreSQL", () => {
  async function setup(cap = 1e9) {
    const h = await createTestDatabase(); cleanup.push(() => h.drop());
    const config = benchmarkConfig(); config.budget.capNano = cap; config.budget.perDecisionNano = Math.min(cap,2e7);
    const manifest = planExperiment(config,MASTER), store = new ExperimentStore(h.db);
    await store.create(manifest,MASTER,SEED_KEY);
    // New disposable test account only. Never import or update the existing arena ledger.
    await PostgresBudget.importLedger(h.db,{ version: 2,totalNano: 5e9,spentNano:0,reportedNano:0,unreportedNano:0,reservedTotalNano:0,overrunNano:0,requests:0,refused:0 },config.budget.accountId);
    return { h,manifest,store };
  }
  async function owner(h: Awaited<ReturnType<typeof setup>>) {
    const lease = new TableLease(h.h.db,`benchmark:${h.manifest.id}`); cleanup.push(() => lease.release());
    await lease.start({ onAcquired: async () => { await PostgresBudget.reconcileOrphans(h.h.db,lease); await h.store.recover(h.manifest.id,lease); }, onLost() {} });
    return lease;
  }
  it("stores manifests idempotently, encrypts seeds, rejects tampering and releases only a finished block", async () => {
    const {h,manifest,store} = await setup();
    await store.create(manifest,MASTER,SEED_KEY);
    expect((await store.unlock(manifest.id,SEED_KEY)).manifest).toEqual(manifest);
    await expect(store.unlock(manifest.id,"33".repeat(32))).rejects.toThrow(/seed unavailable/);
    await expect(store.create(manifest,MASTER,"33".repeat(32))).rejects.toThrow();
    const resetAttempt=planExperiment({...manifest.config,name:"reset cap"},MASTER);
    await expect(store.create(resetAttempt,MASTER,SEED_KEY)).rejects.toThrow(/reused budget authorization/);
    const [row] = await h.db.select().from(schema.benchmarkExperiments);
    expect(JSON.stringify(row)).not.toContain(MASTER);
    await expect(h.db.execute(sql`UPDATE benchmark_experiments SET manifest='{}'::jsonb WHERE id=${manifest.id}`)).rejects.toThrow();
    await expect(h.db.execute(sql`DELETE FROM benchmark_experiments WHERE id=${manifest.id}`)).rejects.toThrow();
    await expect(h.db.execute(sql`INSERT INTO benchmark_trials(experiment_id,trial_index,block_no,table_id) VALUES(${manifest.id},999,0,'forged')`)).rejects.toThrow();
    await expect(store.revealBlock(manifest.id,0,SEED_KEY)).rejects.toThrow(/withheld/);
  });
  it("records six rotated trials, replays exact settlements, isolates information, and resumes without spending twice", async () => {
    const {h,manifest,store} = await setup(); let requests = 0;
    await runExperiment(h.db,manifest.id,{ seedKey:SEED_KEY,maxTrials:2,mock: { behavior: r => {
      requests++;
      const text = JSON.stringify(r.body.messages);
      expect(text).not.toContain(MASTER); expect(text).not.toContain(SEED_KEY); expect(text).not.toContain(manifest.id);
      for (const a of manifest.config.agents) expect(text).not.toContain(agentIdentity(a).modelId);
      return { kind:"legal",style:"passive" };
    } } });
    let results = await store.results(manifest.id);
    expect(results.map(t => t.status)).toEqual(["complete","complete","pending","pending","pending","pending"]);
    expect(results[0]!.result!.reasons).toEqual([]);
    await expect(store.revealBlock(manifest.id,0,SEED_KEY)).rejects.toThrow(/withheld/);
    expect(await listHands(h.db,{limit:100})).toEqual([]);
    expect(await handDetail(h.db,manifest.schedule[0]!.handId)).toBeNull();
    expect(await listReviewRuns(h.db,{limit:100,exclude:null})).toEqual([]);
    expect(await reviewRun(h.db,manifest.schedule[0]!.tableId)).toBeNull();
    expect((await h.db.select().from(schema.aiDecisions)).every(d => !d.rated)).toBe(true);
    const before = (await experimentReport(h.db,manifest.id)).accounting;
    await runExperiment(h.db,manifest.id,{ seedKey:SEED_KEY,mock:{behavior:() => ({kind:"legal",style:"passive"})} });
    results = await store.results(manifest.id); expect(results.every(r => r.result?.rated)).toBe(true);
    for (const t of manifest.schedule) {
      expect(await replayStoredHand(h.db,t.handId)).toMatchObject({identical:true,seedVerified:true,differences:[]});
      expect(results[t.index]!.result!.participants.map(p => p.agentId)).toEqual(t.seats);
    }
    const reveal = await store.revealBlock(manifest.id,0,SEED_KEY); expect(reveal.seed).toHaveLength(64);
    const report = await experimentReport(h.db,manifest.id);
    expect((await h.db.select().from(schema.aiDecisions)).every(d => d.rated)).toBe(true);
    expect(report).toMatchObject({ratedBlocks:1,terminal:true,rankings:null,accounting:{heldNano:0,missingDecisionAudits:0,unattributedOrInterruptedCostNano:0}});
    expect(report.agents.every(a => a.hands===6 && a.ci95BbPer100===null)).toBe(true);
    expect(report.agents.reduce((n,a) => n+a.netChips,0)).toBe(0);
    expect(before.requests).toBe(requests); expect(report.accounting.requests).toBeGreaterThan(requests);
    expect(report.accounting.chargedNano).toBe(report.accounting.requests*100000);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY});
    expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(report.accounting);
    const lease = await owner({h,manifest,store});
    await store.finish(manifest.id,0,results[0]!.result!,lease);
    await expect(store.finish(manifest.id,0,{...results[0]!.result!,rated:false},lease)).rejects.toThrow(/Conflicting/);
    await expect(h.db.execute(sql`UPDATE benchmark_trials SET result='{}'::jsonb WHERE experiment_id=${manifest.id} AND trial_index=0`)).rejects.toThrow();
  });
  it("enforces one experiment owner and shares its cap across concurrent sessions and restarts", async () => {
    const h = await setup(200000000), lease = await owner(h), c=h.manifest.config;
    await expect(runExperiment(h.h.db,h.manifest.id,{seedKey:SEED_KEY})).rejects.toThrow(/already owned/);
    const a = await PostgresBudget.open(h.h.db,lease,.2,.02,c.budget.accountId,h.manifest.id);
    const b = await PostgresBudget.open(h.h.db,lease,.2,.02,c.budget.accountId,h.manifest.id);
    const reservations = await Promise.all(Array.from({length:30},(_,i) => (i%2?a:b).reserve("mock",.02,0,`cap${i}:1`)));
    expect(reservations.filter(r => r.ok)).toHaveLength(10);
    await a.close(); await b.close(); await lease.release();
    const next = await owner(h), reopened = await PostgresBudget.open(h.h.db,next,.2,.02,c.budget.accountId,h.manifest.id);
    expect(await reopened.reserve("mock",.001,0,"new:1")).toMatchObject({ok:false,reason:"insufficient_budget"});
    const another = planExperiment({...c,name:"second experiment",budget:{...c.budget,authorizationId:"separate-test-authorization"}},MASTER); await h.store.create(another,MASTER,SEED_KEY);
    const otherLease = new TableLease(h.h.db,`benchmark:${another.id}`);cleanup.push(() => otherLease.release()); await otherLease.start({onAcquired(){},onLost(){}});
    const other = await PostgresBudget.open(h.h.db,otherLease,.2,.02,c.budget.accountId,another.id);
    await expect(h.h.db.execute(sql`UPDATE budget_sessions SET experiment_id=${another.id} WHERE id=${a.sessionId}`)).rejects.toThrow();
    expect((await other.reserve("mock",.02,0,"other:1")).ok).toBe(true); await other.close();
    expect((await experimentReport(h.h.db,h.manifest.id)).accounting.chargedNano).toBe(200000000);
    await expect(PostgresBudget.open(h.h.db,next,.2,.02,"wrong-account",h.manifest.id)).rejects.toThrow();
  });
  it("recovers a SIGKILL after dispatch without rerunning the trial or refunding its uncertain hold", async () => {
    const h = await setup();
    const child = fork(join(import.meta.dirname,"fixtures/benchmark-worker.ts"),[],{execArgv:["--import","tsx"],env:{PATH:process.env.PATH,PHASE2_DB:h.h.url,PHASE2_ID:h.manifest.id,PHASE2_KEY:SEED_KEY},stdio:["ignore","ignore","ignore","ipc"]});
    cleanup.push(async () => { child.kill("SIGKILL"); });
    await Promise.race([once(child,"message"), once(child,"exit").then(() => {throw new Error("worker exited before dispatch");}),new Promise((_,reject) => setTimeout(() => reject(new Error("worker timeout")),15000).unref())]);
    const before = await PostgresBudget.accountSnapshot(h.h.db,h.manifest.config.budget.accountId);expect(before.heldUsd).toBeGreaterThan(0);
    const exited = once(child,"exit"); child.kill("SIGKILL"); await exited;
    // Accelerate only this dead test worker's lease expiration in the disposable DB.
    await h.h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${h.manifest.id}`}`);
    await runExperiment(h.h.db,h.manifest.id,{seedKey:SEED_KEY,maxTrials:0});
    const rows = await h.store.results(h.manifest.id);
    expect(rows[0]!.status).toBe("invalid");expect(rows.slice(1).every(r => r.status==="pending")).toBe(true);
    const after = await experimentReport(h.h.db,h.manifest.id);
    expect(after.accounting.heldNano).toBe(0);expect(after.accounting.recoveredNano).toBe(Math.round(before.heldUsd*1e9));expect(after.accounting.requests).toBe(1);
    await runExperiment(h.h.db,h.manifest.id,{seedKey:SEED_KEY,maxTrials:0});
    expect((await experimentReport(h.h.db,h.manifest.id)).accounting).toEqual(after.accounting);
  });
  it("stops before inference when recording fails, then invalidates the interrupted trial on recovery", async () => {
    const {h,manifest,store} = await setup();let requests=0;
    await h.db.execute(sql`CREATE FUNCTION fail_benchmark_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected recording failure'; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_benchmark_record BEFORE INSERT ON hand_events FOR EACH ROW EXECUTE FUNCTION fail_benchmark_record()`);
    await expect(runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:1,mock:{behavior:() => {requests++;return {kind:"legal"};}}})).rejects.toThrow(/Benchmark stopped/);
    expect(requests).toBe(0);
    await h.db.execute(sql`DROP TRIGGER fail_benchmark_record ON hand_events`);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:0});
    expect((await store.results(manifest.id))[0]!.status).toBe("invalid");
    expect((await experimentReport(h.db,manifest.id)).ratedBlocks).toBe(0);
  });
  it("invalidates a durable hand if publication crashes, without repeating completed inference", async () => {
    const {h,manifest,store} = await setup();
    await h.db.execute(sql`CREATE FUNCTION reject_benchmark_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='complete' THEN RAISE EXCEPTION 'injected publication failure'; END IF; RETURN NEW; END $$`);
    await h.db.execute(sql`CREATE TRIGGER reject_benchmark_publish BEFORE UPDATE ON benchmark_trials FOR EACH ROW EXECUTE FUNCTION reject_benchmark_publish()`);
    await expect(runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:1,mock:{behavior:() => ({kind:"legal",style:"passive"})}})).rejects.toThrow(/Benchmark stopped/);
    const before=(await experimentReport(h.db,manifest.id)).accounting;
    expect(before.requests).toBeGreaterThan(0);expect(before.heldNano).toBe(0);
    expect((await store.results(manifest.id))[0]!.status).toBe("running");
    await h.db.execute(sql`DROP TRIGGER reject_benchmark_publish ON benchmark_trials`);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:0});
    expect((await store.results(manifest.id))[0]!.status).toBe("invalid");
    expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(before);
    const [table]=await h.db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id,manifest.schedule[0]!.tableId));
    expect(table!.recordingStatus).toBe("invalid");
    expect((await h.db.select().from(schema.aiDecisions)).every(d => !d.rated)).toBe(true);
  });
  it("stops on a real database outage after dispatch and recovers an exact conservative debit", async () => {
    const {h,manifest,store}=await setup();
    const admin=connect(process.env.TEST_DATABASE_ADMIN_URL!);cleanup.push(()=>admin.close());
    const name=new URL(h.url).pathname.slice(1);if(!/^arena_test_[0-9a-f]+$/.test(name))throw new Error("Not disposable");
    let requests=0,dispatched!:()=>void;
    const first=new Promise<void>(r=>{dispatched=r;});
    const running=runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:1,mock:{behavior:()=>{requests++;dispatched();return {kind:"slow",delayMs:200,then:{kind:"legal"}};}}});
    const outcome=running.then(()=>false,()=>true);
    await first;
    try {
      await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS false`);
      await admin.db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${name}`);
      expect(await outcome).toBe(true);expect(requests).toBe(1);
    } finally {await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS true`);}
    // The disconnected coordinator cannot release its row; simulate expiry of this dead owner only.
    await h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:0});
    const report=await experimentReport(h.db,manifest.id);
    expect(report.accounting.heldNano).toBe(0);expect(report.accounting.requests).toBe(1);expect(report.accounting.recoveredNano).toBeGreaterThan(0);
    expect((await store.results(manifest.id))[0]!.status).toBe("invalid");
  });
  it("refuses changed application versions before opening a session or spending", async () => {
    const {h,manifest,store}=await setup();
    const changed=planExperiment({...manifest.config,budget:{...manifest.config.budget,authorizationId:"incompatible-version-test"},versions:{...manifest.config.versions,applicationDigest:"00".repeat(32)}},MASTER);
    await store.create(changed,MASTER,SEED_KEY);
    await expect(runExperiment(h.db,changed.id,{seedKey:SEED_KEY})).rejects.toThrow(/Incompatible/);
    expect((await experimentReport(h.db,changed.id)).accounting.requests).toBe(0);
    expect((await store.results(changed.id)).every(t=>t.status==="pending")).toBe(true);
  });
  it("keeps configurations of the same model separate in ordinary review and leaves legacy identity unknown", async () => {
    const {h}=await setup();
    const table=new Harness({tableId:"ordinary-configs"});
    for(let seat=0;seat<6;seat++)table.actor.setSeatPolicy(seat,{refill:{kind:"ai",agentId:`actual-${seat}`,modelId:"vendor/shared",label:`Agent ${seat}`}});
    const recorder=new HandRecorder(h.db,undefined,undefined,r=>r.occupant.kind==="ai"?digest({agent:r.occupant.agentId,config:r.seat}):null);
    await recorder.registerTable(table.actor.config,undefined,true);table.actor.subscribe(recorder);table.actor.start();table.playHands(1);table.actor.stop();await recorder.complete(1);
    const review=await reviewRun(h.db,table.actor.config.tableId);
    expect(review!.players).toHaveLength(6);expect(new Set(review!.players.map(p=>p.key)).size).toBe(6);
    const sessions=await h.db.select().from(schema.seatSessions).where(eq(schema.seatSessions.tableId,table.actor.config.tableId));
    expect(sessions.every(s=>s.agentConfigHash!==null)).toBe(true);
    const legacy=new Harness({tableId:"ordinary-legacy"}).withAis([0,1]);
    const oldRecorder=new HandRecorder(h.db);await oldRecorder.registerTable(legacy.actor.config);legacy.actor.subscribe(oldRecorder);legacy.actor.start();legacy.playHands(1);legacy.actor.stop();await oldRecorder.flush();
    const [old]=await h.db.select().from(schema.arenaTables).where(eq(schema.arenaTables.id,"ordinary-legacy"));expect(old!.recordingStatus).toBe("legacy");
    const oldParticipants=await h.db.execute<{hash:string|null}>(sql`SELECT p.agent_config_hash AS hash FROM hand_participants p JOIN hands h ON h.id=p.hand_id WHERE h.table_id='ordinary-legacy'`);
    expect(oldParticipants.rows.every(p=>p.hash===null)).toBe(true);
  });
  it("excludes provider mismatches and detects incompatible replay versions and corrupted settlements", async () => {
    const {h,manifest,store} = await setup();
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,maxTrials:1,mock:{behavior:() => ({kind:"mismatch",servedModel:"wrong/model"})}});
    const result=(await store.results(manifest.id))[0]!.result!;expect(result.rated).toBe(false);expect(result.reasons).toContain("provider-mismatch");
    const trial=manifest.schedule[0]!;
    await h.db.update(schema.hands).set({engineId:"other@9"}).where(eq(schema.hands.id,trial.handId));
    await expect(replayStoredHand(h.db,trial.handId)).rejects.toThrow(/Incompatible/);
    await h.db.update(schema.hands).set({engineId:manifest.config.versions.engineId}).where(eq(schema.hands.id,trial.handId));
    await h.db.execute(sql`UPDATE hand_participants SET net=net+1 WHERE hand_id=${trial.handId} AND seat_no=0`);
    expect((await replayStoredHand(h.db,trial.handId)).identical).toBe(false);
    expect((await buildTrialResult(h.db,manifest,trial)).reasons).toContain("chip-conservation");
    expect(digest(await store.manifest(manifest.id))).toBe(digest(manifest));
  });
});
