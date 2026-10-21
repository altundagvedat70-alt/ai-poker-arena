import {fork} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import {readFileSync} from "node:fs";
import {afterEach,describe,expect,it} from "vitest";
import {eq,sql} from "drizzle-orm";
import {connect,schema} from "@arena/db";
import {createTestDatabase,testDatabaseAvailable} from "@arena/db/testing";
import {ModelRegistry,defaultLineup,resolveLineup} from "@arena/ai";
import {planExperiment,type ExperimentConfig} from "../src/benchmark/plan";
import {ExperimentStore} from "../src/benchmark/store";
import {runExperiment} from "../src/benchmark/runner";
import {experimentReport} from "../src/benchmark/statistics";
import {runChampionship,championshipReport} from "../src/championship/director";
import {PostgresBudget} from "../src/accounting/PostgresBudget";
import {replayStoredHand} from "../src/recording/replay";
import {ArenaSession} from "../src/server/ArenaSession";
import {headsUpConfig,elimination} from "./heads-up-helpers";
import {MASTER,SEED_KEY} from "./benchmark-helpers";

const available=await testDatabaseAvailable(),cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
const passive={behavior:()=>({kind:"legal" as const,style:"passive" as const})};
const aggressive={behavior:()=>({kind:"legal" as const,style:"aggressive" as const})};
async function setup(config:ExperimentConfig) {
  const h=await createTestDatabase();cleanup.push(()=>h.drop());const manifest=planExperiment(config,MASTER),store=new ExperimentStore(h.db);
  await store.create(manifest,MASTER,SEED_KEY);
  await PostgresBudget.importLedger(h.db,{version:2,totalNano:5e9,spentNano:0,reportedNano:0,unreportedNano:0,reservedTotalNano:0,overrunNano:0,requests:0,refused:0},config.budget.accountId);
  return {h,manifest,store};
}
describe.skipIf(!available)("heads-up application, experiments and championships (disposable PostgreSQL)",()=>{
  it("plays exactly two active players through ArenaSession without changing six-player defaults",async()=>{
    const registry=ModelRegistry.fromJson(JSON.parse(readFileSync(join(import.meta.dirname,"../../../config/models.json"),"utf8")));
    const session=await ArenaSession.create({runId:"practice-heads-up",mode:"practice",hands:4,sessionCapUsd:.1,lineup:resolveLineup(registry,defaultLineup(registry),{promptTokens:2000}).lineup!,ledgerPath:"/private/tmp/unused-heads-up-ledger",minThinkDisplayMs:0,interHandMs:0,playerCount:2},{event(){},decision(){},status(){},run(){},handResult(){}});
    cleanup.push(()=>session.halt("cleanup"));session.start();await session.done;
    expect(session.runInfo.roster).toHaveLength(2);expect(session.actor.config.maxSeats).toBe(2);expect(session.statusSnapshot().completedHands).toBe(4);expect(session.statusSnapshot().chips.allBalanced).toBe(true);
  });
  it("reuses Phase 2 records for fixed-hand cash matches, paired seats, accounting and compatible replays",async()=>{
    const {h,manifest,store}=await setup(headsUpConfig(undefined,2,3));
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,mock:passive});
    const rows=await store.results(manifest.id);expect(rows).toHaveLength(6);expect(rows.every(r=>r.result?.rated)).toBe(true);
    for(const t of manifest.schedule)expect(await replayStoredHand(h.db,t.handId)).toMatchObject({identical:true,seedVerified:true});
    const report=await experimentReport(h.db,manifest.id);expect(report.ratedBlocks).toBe(3);expect(report.agents.every(a=>a.hands===6&&a.ci95BbPer100===null)).toBe(true);
    expect(report.accounting).toMatchObject({heldNano:0,missingDecisionAudits:0,unattributedOrInterruptedCostNano:0});expect(report.accounting.chargedNano).toBe(report.accounting.requests*100000);
    const initial=report.accounting;await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY});expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(initial);
  });
  it("completes best-of-three elimination, skips unused slots, has exactly one winner per played match and reconciles all charges",async()=>{
    const {h,manifest,store}=await setup(headsUpConfig(elimination("best-of",3),2,60));
    await expect(runExperiment(h.db,manifest.id,{seedKey:SEED_KEY})).rejects.toThrow(/director/);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:aggressive});
    const report=await championshipReport(h.db,manifest.id);
    expect(report.persistedStatus).toBe("complete");const result=report.outcome as {winner:string;standings:{matchWins:number}[]};expect(manifest.config.agents.map(a=>a.id)).toContain(result.winner);
    const played=report.matches.filter(m=>m.status==="complete");expect(played.length).toBeGreaterThanOrEqual(2);expect(played.length).toBeLessThanOrEqual(3);
    for(const m of played){expect(m.result!.winner).not.toBeNull();expect(Object.values(m.result!.stacks).sort((a,b)=>a-b)).toEqual([0,40]);}
    expect(result.standings.find(s=>s.matchWins===2)).toBeDefined();
    expect(report.benchmark.accounting).toMatchObject({heldNano:0,missingDecisionAudits:0,unattributedOrInterruptedCostNano:0});
    const rows=await store.results(manifest.id),complete=rows.filter(r=>r.status==="complete");
    expect(rows.every(r=>r.status==="complete"||r.result?.reasons[0]?.startsWith("not-played:"))).toBe(true);
    for(const row of complete)expect((await replayStoredHand(h.db,row.result!.handId)).identical).toBe(true);
    const before=report.benchmark.accounting;await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY});expect((await championshipReport(h.db,manifest.id)).benchmark.accounting).toEqual(before);
    await expect(h.db.execute(sql`UPDATE championship_matches SET result='{}'::jsonb WHERE experiment_id=${manifest.id} AND match_no=0`)).rejects.toThrow();
    await expect(h.db.execute(sql`DELETE FROM championships WHERE experiment_id=${manifest.id}`)).rejects.toThrow();
    await expect(h.db.execute(sql`INSERT INTO championship_matches(experiment_id,match_no) VALUES(${manifest.id},999)`)).rejects.toThrow();
    console.log(JSON.stringify({championship:"best-of-3",status:report.persistedStatus,playedMatches:played.length,recordedHands:complete.length,requests:before.requests,chargedNano:before.chargedNano,heldNano:before.heldNano}));
  });
  it("completes three-entrant round-robin standings with only two-player tables",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination("round-robin"),3,60));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:aggressive});const report=await championshipReport(h.db,manifest.id);
    expect(report.persistedStatus).toBe("complete");expect(report.matches).toHaveLength(3);expect(report.matches.every(m=>m.status==="complete"&&m.result!.winner!==null)).toBe(true);
    const outcome=report.outcome as {standings:{points:number}[];rankings:null};expect(outcome.standings).toHaveLength(3);expect(outcome.standings.reduce((n,s)=>n+s.points,0)).toBe(3);expect(outcome.rankings).toBeNull();
    const tables=await h.db.select().from(schema.arenaTables);expect(tables.every(t=>(t.config as {maxSeats:number}).maxSeats===2)).toBe(true);
  });
  it("completes fixed-hand cash series with declared draws and no elimination or arbitrary tiebreaker",async()=>{
    const config=headsUpConfig({format:"best-of",bestOf:3,mode:"cash",levels:[{afterHands:0,smallBlind:1,bigBlind:2}]},2,2),{h,manifest}=await setup(config);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:passive});const report=await championshipReport(h.db,manifest.id);
    expect(report.persistedStatus).toBe("complete");expect(report.matches.every(m=>m.status==="complete"&&m.result?.hands===4&&m.result.winner===null)).toBe(true);
    expect(report.outcome).toMatchObject({winner:null,leaders:manifest.config.agents.map(a=>a.id),rankings:null});expect(report.benchmark.accounting.heldNano).toBe(0);
  });
  it("resumes only at durable boundaries and advances blind levels by completed hands",async()=>{
    const {h,manifest,store}=await setup(headsUpConfig(elimination(),2,60));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:2,mock:passive});
    let rows=await store.results(manifest.id);expect(rows.filter(r=>r.status==="complete")).toHaveLength(2);
    const before=(await experimentReport(h.db,manifest.id)).accounting;
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:1,mock:passive});rows=await store.results(manifest.id);
    expect(rows[2]!.result).toMatchObject({smallBlind:2,bigBlind:4});
    expect(rows[2]!.result!.participants.map(p=>p.startStack)).toEqual(rows[1]!.result!.participants.map(p=>p.endStack));
    const after=(await experimentReport(h.db,manifest.id)).accounting;expect(after.requests).toBeGreaterThan(before.requests);expect(after.heldNano).toBe(0);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:aggressive});expect((await championshipReport(h.db,manifest.id)).persistedStatus).toBe("complete");
  });
  it("stops a budget-exhausted championship without issuing inference or naming a winner",async()=>{
    const c=headsUpConfig(elimination(),2,20);c.budget.capNano=1;c.budget.perDecisionNano=1;const {h,manifest}=await setup(c);let requests=0;
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;return {kind:"legal"};}}});
    const report=await championshipReport(h.db,manifest.id);expect(report.persistedStatus).toBe("invalid");expect(report.matches[0]!.result!.winner).toBeNull();expect(requests).toBe(0);expect(report.benchmark.accounting).toMatchObject({heldNano:0,chargedNano:0,requests:0});
  });
  it("refuses advancement from provider-mismatched decisions",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,20));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>({kind:"mismatch",servedModel:"wrong/model"})}});
    const report=await championshipReport(h.db,manifest.id);expect(report.persistedStatus).toBe("invalid");expect(report.matches[0]!.result!.winner).toBeNull();
    expect(report.benchmark.agents.some(a=>a.categories["provider-mismatch"]!>0)).toBe(true);
  });
  it("keeps correction and timeout/fallback diagnostics separate and disqualifies both",async()=>{
    for(const behavior of [{kind:"out_of_range" as const},{kind:"slow" as const,delayMs:250,then:{kind:"legal" as const}}]) {
      const c=headsUpConfig(elimination(),2,20);c.rules.timeoutMs=100;const {h,manifest}=await setup(c);
      await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>behavior}});const report=await championshipReport(h.db,manifest.id);
      expect(report.persistedStatus).toBe("invalid");expect(report.matches[0]!.result?.winner).toBeNull();
      if(behavior.kind==="out_of_range")expect(report.benchmark.agents.some(a=>a.correctionRate!>0)).toBe(true);
      else expect(report.benchmark.agents.some(a=>a.categories.timeout!>0&&a.fallbackRate!>0)).toBe(true);
    }
  });
  it("blocks the first inference on recording failure and recovers to an invalid match",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,20));let requests=0;
    await h.db.execute(sql`CREATE FUNCTION fail_hu_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected recording outage'; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_hu_record BEFORE INSERT ON hand_events FOR EACH ROW EXECUTE FUNCTION fail_hu_record()`);
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;return {kind:"legal"};}}})).rejects.toThrow(/recover/);expect(requests).toBe(0);
    await h.db.execute(sql`DROP TRIGGER fail_hu_record ON hand_events`);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});expect((await championshipReport(h.db,manifest.id)).persistedStatus).toBe("invalid");
  });
  it("reconstructs a completed match after result-publication failure without repeating its paid-path work",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,60));
    await h.db.execute(sql`CREATE FUNCTION fail_hu_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='complete' THEN RAISE EXCEPTION 'injected publication outage'; END IF; RETURN NEW; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_hu_publish BEFORE UPDATE ON championship_matches FOR EACH ROW EXECUTE FUNCTION fail_hu_publish()`);
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:aggressive})).rejects.toThrow();
    const before=(await experimentReport(h.db,manifest.id)).accounting;expect(before.requests).toBeGreaterThan(0);
    await h.db.execute(sql`DROP TRIGGER fail_hu_publish ON championship_matches`);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    const report=await championshipReport(h.db,manifest.id);expect(report.persistedStatus).toBe("complete");expect(report.benchmark.accounting).toEqual(before);
  });
  it("reconciles a SIGKILL after dispatch exactly once, refuses a competing director, and never advances the interrupted match",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,20));
    const child=fork(join(import.meta.dirname,"fixtures/championship-worker.ts"),[],{execArgv:["--import","tsx"],env:{PATH:process.env.PATH,PHASE3_DB:h.url,PHASE3_ID:manifest.id,PHASE3_KEY:SEED_KEY},stdio:["ignore","ignore","ignore","ipc"]});cleanup.push(async()=>{child.kill("SIGKILL");});
    await Promise.race([once(child,"message"),once(child,"exit").then(()=>{throw new Error("worker exited");}),new Promise((_,reject)=>setTimeout(()=>reject(new Error("worker timeout")),15000).unref())]);
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY})).rejects.toThrow(/already owned/);
    const held=(await experimentReport(h.db,manifest.id)).accounting.heldNano;expect(held).toBeGreaterThan(0);
    const exited=once(child,"exit");child.kill("SIGKILL");await exited;
    await h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});const report=await championshipReport(h.db,manifest.id);
    expect(report.persistedStatus).toBe("invalid");expect(report.benchmark.accounting).toMatchObject({heldNano:0,recoveredNano:held,requests:1});
    const before=report.benchmark.accounting;await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});expect((await championshipReport(h.db,manifest.id)).benchmark.accounting).toEqual(before);
  });
  it("stops after ownership becomes uncertain and never sends the next request",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,20));let requests=0,expired:Promise<unknown>|undefined;
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;expired=h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`).then(()=>undefined);return {kind:"slow",delayMs:150,then:{kind:"legal"}};}}})).rejects.toThrow(/recover/);
    await expired;expect(requests).toBe(1);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});expect((await championshipReport(h.db,manifest.id)).persistedStatus).toBe("invalid");
  });
  it("stops on a real database outage, keeps reservations, and recovers without duplicate dispatch",async()=>{
    const {h,manifest}=await setup(headsUpConfig(elimination(),2,20));const admin=connect(process.env.TEST_DATABASE_ADMIN_URL!);cleanup.push(()=>admin.close());const name=new URL(h.url).pathname.slice(1);if(!/^arena_test_[0-9a-f]+$/.test(name))throw new Error("not disposable");
    let requests=0,dispatched!:()=>void;const first=new Promise<void>(r=>{dispatched=r;});
    const running=runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;dispatched();return {kind:"slow",delayMs:200,then:{kind:"legal"}};}}}).then(()=>false,()=>true);await first;
    try{await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS false`);await admin.db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${name}`);expect(await running).toBe(true);expect(requests).toBe(1);}finally{await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS true`);}
    await h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});const report=await championshipReport(h.db,manifest.id);expect(report.persistedStatus).toBe("invalid");expect(report.benchmark.accounting.heldNano).toBe(0);expect(report.benchmark.accounting.requests).toBe(1);
  });
});
