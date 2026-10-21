import {fork} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import {afterEach,describe,expect,it} from "vitest";
import {sql} from "drizzle-orm";
import {type ArenaDb} from "@arena/db";
import {createTestDatabase,testDatabaseAvailable} from "@arena/db/testing";
import {canonical,digest,type ExperimentConfig} from "@arena/ai";
import type {RecordedRequest} from "@arena/mock-openrouter";
import {planExperiment} from "../src/benchmark/plan";
import {ExperimentStore} from "../src/benchmark/store";
import {runExperiment} from "../src/benchmark/runner";
import {experimentReport} from "../src/benchmark/statistics";
import {runChampionship,championshipReport} from "../src/championship/director";
import {auditDecisionSnapshots} from "../src/championship/audit";
import {PostgresBudget} from "../src/accounting/PostgresBudget";
import {replayStoredHand} from "../src/recording/replay";
import {MASTER,SEED_KEY,benchmarkConfig} from "./benchmark-helpers";
import {headsUpConfig,elimination} from "./heads-up-helpers";
import {contextConfig,selective,sitAndGoConfig} from "./sit-and-go-helpers";

const available=await testDatabaseAvailable(),cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
const hunter=(id:string,parameters:Partial<{pushFoldBb:number;betFraction:number;style:"tight"|"standard"|"loose"}>={})=>({id,kind:"local" as const,policy:{name:"hunter" as const,version:"hunter-baseline-v1" as const,parameters:{pushFoldBb:12,betFraction:0.6,style:"standard" as const,...parameters}}});
const withHunter=(c:ExperimentConfig,at=0):ExperimentConfig=>({...c,agents:c.agents.map((a,i)=>i===at?hunter(a.id):a)});
async function setup(config:ExperimentConfig,master=MASTER) {
  const h=await createTestDatabase();cleanup.push(()=>h.drop());
  await PostgresBudget.importLedger(h.db,{version:2,totalNano:5e9,spentNano:0,reportedNano:0,unreportedNano:0,reservedTotalNano:0,overrunNano:0,requests:0,refused:0},config.budget.accountId);
  const manifest=planExperiment(config,master),store=new ExperimentStore(h.db);await store.create(manifest,master,SEED_KEY);
  return {h,manifest,store};
}
/**
 * Mock LLM opponents with distinct legal styles by model, counting every provider request. Two
 * "aggressive" mocks re-raise each other by the minimum for hundreds of requests, so only passive
 * and random styles are used.
 */
function styled(seen:RecordedRequest[]) {
  const styles=["passive","random"] as const;
  return {behavior:(q:RecordedRequest)=>{seen.push(q);return {kind:"legal" as const,style:styles[Number.parseInt(digest(q.body.model).slice(0,2),16)%2]!};}};
}
async function decisionsOf(db:ArenaDb,id:string) {
  return (await db.execute<{agent_id:string;model_id:string;prompt_version:string;prompt_hash:string;attempts:number;cost_usd:number|null;source:string;parsed:unknown;final_action:unknown;agent_config_hash:string;turn_id:string}>(sql`SELECT d.agent_id,d.model_id,d.prompt_version,d.prompt_hash,d.attempts,d.cost_usd,d.source,d.parsed,d.final_action,d.agent_config_hash,d.turn_id
    FROM ai_decisions d JOIN hands x ON x.id=d.hand_id JOIN benchmark_trials t ON t.table_id=x.table_id WHERE t.experiment_id=${id} ORDER BY t.trial_index,d.state_version`)).rows;
}
async function reconciled(db:ArenaDb,id:string,interrupted=false) {
  const {accounting:a}=await experimentReport(db,id);
  expect(a.heldNano).toBe(0);if(!interrupted)expect(a).toMatchObject({missingDecisionAudits:0,unattributedOrInterruptedCostNano:0,recoveredNano:0});
  const open=await db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM budget_sessions WHERE experiment_id=${id} AND NOT closed`);expect(open.rows[0]!.n).toBe(0);
  return a;
}
/** Hunter decisions: attributed to the policy, prompt-free, cost-free, with private diagnostics. */
function expectHunterRecords(rows:Awaited<ReturnType<typeof decisionsOf>>,config:ReturnType<typeof hunter>) {
  const mine=rows.filter(r=>r.agent_id===config.id);expect(mine.length).toBeGreaterThan(0);
  for(const r of mine) {
    expect(r).toMatchObject({model_id:"local/hunter-baseline-v1",prompt_version:"hunter-baseline-v1",attempts:0,cost_usd:null,agent_config_hash:digest(config)});
    expect(r.parsed).toMatchObject({policy:{name:"hunter",version:"hunter-baseline-v1",configHash:digest(config)},snapshot:r.prompt_hash});
    if(r.source==="model")expect(canonical((r.parsed as {intent:unknown}).intent)).toBe(canonical(r.final_action));
  }
  return mine;
}

describe.skipIf(!available)("The Hunter in benchmarks and championships (disposable PostgreSQL, local policy + mock LLMs)",()=>{
  it("plays a six-max cash benchmark against mock LLMs with correct attribution, rotation, certification and zero cost",async()=>{
    const config=withHunter(benchmarkConfig({blocks:4})),seen:RecordedRequest[]=[],{h,manifest,store}=await setup(config);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,mock:styled(seen)});
    const rows=await store.results(manifest.id);expect(rows).toHaveLength(24);expect(rows.every(r=>r.status==="complete"&&r.result!.rated)).toBe(true);
    for(const r of rows)expect(await replayStoredHand(h.db,r.result!.handId)).toMatchObject({identical:true,seedVerified:true});
    // Rotation: the Hunter holds every seat once per block, and each hand attributes its seat to it.
    for(let b=0;b<4;b++)expect(rows.filter(r=>r.block===b).map(r=>r.result!.participants.find(p=>p.agentId==="agent-0")!.seat).sort()).toEqual([0,1,2,3,4,5]);
    const decisions=await decisionsOf(h.db,manifest.id),mine=expectHunterRecords(decisions,hunter("agent-0"));
    const sessions=await h.db.execute<{model_id:string;agent_config_hash:string}>(sql`SELECT s.model_id,s.agent_config_hash FROM seat_sessions s JOIN benchmark_trials t ON t.table_id=s.table_id WHERE t.experiment_id=${manifest.id} AND s.agent_id='agent-0'`);
    expect(sessions.rows).toHaveLength(24);expect(sessions.rows.every(s=>s.model_id==="local/hunter-baseline-v1"&&s.agent_config_hash===digest(config.agents[0]))).toBe(true);
    const report=await experimentReport(h.db,manifest.id),hunterRow=report.agents.find(a=>a.agentId==="agent-0")!;
    expect(report.ratedBlocks).toBe(4);
    expect(hunterRow).toMatchObject({modelId:"local/hunter-baseline-v1",hands:24,accountedCostUsd:0,decisions:mine.length,categories:{"valid-local":mine.length}});
    // Provider requests come only from the five LLM entrants; none carries the Hunter's identity.
    const llmDecisions=decisions.filter(d=>d.agent_id!=="agent-0").length;
    expect(seen.length).toBe(llmDecisions);expect(seen.every(q=>!JSON.stringify(q.body).includes("hunter"))).toBe(true);
    const budget=await h.db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM budget_requests r JOIN budget_sessions s ON s.id=r.session_id WHERE s.experiment_id=${manifest.id} AND r.decision_key LIKE ${"%:agent-0"}`);expect(budget.rows[0]!.n).toBe(0);
    const a=await reconciled(h.db,manifest.id);expect(a.requests).toBe(seen.length);expect(a.chargedNano).toBe(seen.length*100000);
    await runExperiment(h.db,manifest.id,{seedKey:SEED_KEY,mock:styled([])});expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(a);
    console.log(JSON.stringify({hunterSixMaxCash:{hands:24,hunterDecisions:mine.length,hunterNetChips:hunterRow.netChips,llmRequests:seen.length,chargedNano:a.chargedNano}}));
  },120_000);
  it("plays a heads-up best-of-three elimination series between two Hunter variants with no provider at all",async()=>{
    const base=headsUpConfig(elimination("best-of",3),2,80),config={...base,agents:[hunter("agent-0"),hunter("agent-1",{style:"loose",betFraction:1})]},seen:RecordedRequest[]=[];
    const {h,manifest}=await setup(config);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:styled(seen)});
    const r=await championshipReport(h.db,manifest.id);
    expect(r.persistedStatus).toBe("complete");expect(manifest.config.agents.map(a=>a.id)).toContain((r.outcome as {winner:string}).winner);
    const decisions=await decisionsOf(h.db,manifest.id);expect(decisions.length).toBeGreaterThan(0);
    for(const c of config.agents)expectHunterRecords(decisions,c);
    expect(seen).toHaveLength(0);expect(await reconciled(h.db,manifest.id)).toMatchObject({requests:0,chargedNano:0});
    console.log(JSON.stringify({hunterHeadsUpSeries:{status:r.persistedStatus,matches:r.matches.filter(m=>m.status==="complete").length,decisions:decisions.length,requests:0}}));
  },120_000);
  it("plays a context-aware sit-and-go with five mock LLMs: certified, every Hunter decision re-executed by the audit",async()=>{
    const config=withHunter(contextConfig()),seen:RecordedRequest[]=[],{h,manifest}=await setup(config);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>{seen.push(q);return selective.behavior(q);}}});
    const r=await championshipReport(h.db,manifest.id);
    expect(r.outcome).toMatchObject({status:"complete",certification:"certified"});
    const decisions=await decisionsOf(h.db,manifest.id),mine=expectHunterRecords(decisions,hunter("agent-0"));
    // The Hunter read the same typed context the LLM prompts rendered.
    expect(mine.every(d=>(d.parsed as {diagnostics:{players:number}}).diagnostics.players>=2)).toBe(true);
    const audit=await auditDecisionSnapshots(h.db,manifest.id);
    expect(audit).toMatchObject({mismatches:[],decisions:decisions.length,verified:decisions.length});expect(audit.reexecuted).toBe(mine.filter(d=>d.source==="model").length);
    expect(seen.length).toBe(decisions.length-mine.length);
    const a=await reconciled(h.db,manifest.id);expect(a.chargedNano).toBe(a.requests*100000);
    console.log(JSON.stringify({hunterSitAndGo:{certification:"certified",winner:(r.outcome as {winner:string}).winner,hands:(r.outcome as {hands:number}).hands,hunterDecisions:mine.length,reexecuted:audit.reexecuted,llmRequests:a.requests,chargedNano:a.chargedNano}}));
  },120_000);
  it("plays an all-Hunter sit-and-go deterministically: identical across runs and resumes, zero requests and charges",async()=>{
    const variants=[{},{style:"tight" as const},{style:"loose" as const},{pushFoldBb:6},{pushFoldBb:20,betFraction:1},{betFraction:0.33}];
    const config={...sitAndGoConfig(),agents:variants.map((p,i)=>hunter(`agent-${i}`,p))},seen:RecordedRequest[]=[];
    const one=await setup(config),two=await setup(config);
    await runChampionship(one.h.db,one.manifest.id,{seedKey:SEED_KEY,mock:styled(seen)});
    for(const n of [3,1,4])await runChampionship(two.h.db,two.manifest.id,{seedKey:SEED_KEY,maxHands:n,mock:styled(seen)});
    await runChampionship(two.h.db,two.manifest.id,{seedKey:SEED_KEY,mock:styled(seen)});
    const a=await championshipReport(one.h.db,one.manifest.id),b=await championshipReport(two.h.db,two.manifest.id);
    expect(a.outcome).toMatchObject({status:"complete",certification:"certified"});expect(b.outcome).toEqual(a.outcome);
    const da=await decisionsOf(one.h.db,one.manifest.id),db=await decisionsOf(two.h.db,two.manifest.id),strip=(rows:typeof da)=>rows.map(r=>canonical({...r,parsed:r.parsed}));
    expect(strip(db)).toEqual(strip(da));
    for(const c of config.agents)expectHunterRecords(da,c);
    const audit=await auditDecisionSnapshots(one.h.db,one.manifest.id);expect(audit).toMatchObject({mismatches:[],verified:da.length,reexecuted:da.filter(d=>d.source==="model").length});
    expect(seen).toHaveLength(0);
    for(const t of [one,two])expect(await reconciled(t.h.db,t.manifest.id)).toMatchObject({requests:0,chargedNano:0,heldNano:0});
    console.log(JSON.stringify({allHunterSitAndGo:{winner:(a.outcome as {winner:string}).winner,hands:(a.outcome as {hands:number}).hands,decisions:da.length,identicalAcrossRuns:true,requests:0}}));
  },120_000);
  it("detects a tampered Hunter decision in the audit",async()=>{
    const config={...sitAndGoConfig(),agents:[0,1,2,3,4,5].map(i=>hunter(`agent-${i}`))},{h,manifest}=await setup(config);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:3});
    expect((await auditDecisionSnapshots(h.db,manifest.id)).mismatches).toEqual([]);
    const target=(await decisionsOf(h.db,manifest.id)).find(d=>d.source==="model")!;
    const other=canonical((target.parsed as {intent:{kind:string}}).intent)===canonical({kind:"fold"})?{kind:"check"}:{kind:"fold"};
    await h.db.execute(sql`UPDATE ai_decisions SET parsed=jsonb_set(parsed,'{intent}',${JSON.stringify(other)}::jsonb),final_action=${JSON.stringify(other)}::jsonb WHERE turn_id=${target.turn_id} AND agent_id=${target.agent_id}`);
    const tampered=await auditDecisionSnapshots(h.db,manifest.id);expect(tampered.mismatches).toHaveLength(1);expect(tampered.mismatches[0]).toMatch(/re-execution differs/);
    await h.db.execute(sql`UPDATE ai_decisions SET prompt_hash=${"0".repeat(64)} WHERE turn_id=${target.turn_id} AND agent_id=${target.agent_id}`);
    expect((await auditDecisionSnapshots(h.db,manifest.id)).mismatches[0]).toMatch(/snapshot differs/);
  });
  it("recovers a SIGKILL during a mixed sit-and-go without a champion, keeping earlier Hunter decisions verifiable",async()=>{
    const {h,manifest,store}=await setup(withHunter(contextConfig()));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:3,mock:selective});
    const child=fork(join(import.meta.dirname,"fixtures/championship-worker.ts"),[],{execArgv:["--import","tsx"],env:{PATH:process.env.PATH,PHASE3_DB:h.url,PHASE3_ID:manifest.id,PHASE3_KEY:SEED_KEY},stdio:["ignore","ignore","ignore","ipc"]});cleanup.push(async()=>{child.kill("SIGKILL");});
    await Promise.race([once(child,"message"),once(child,"exit").then(()=>{throw new Error("worker exited");}),new Promise((_,reject)=>setTimeout(()=>reject(new Error("worker timeout")),15000).unref())]);
    const exited=once(child,"exit");child.kill("SIGKILL");await exited;
    await h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    expect((await championshipReport(h.db,manifest.id)).outcome).toMatchObject({status:"invalid",winner:null});
    const rows=await store.results(manifest.id);expect(rows.slice(0,3).every(r=>r.status==="complete")).toBe(true);expect(rows[3]!.result!.reasons).toEqual(["interrupted-trial"]);
    const audit=await auditDecisionSnapshots(h.db,manifest.id);expect(audit.mismatches).toEqual([]);expect(audit.reexecuted).toBeGreaterThan(0);
    const before=await reconciled(h.db,manifest.id,true);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(before);
  });
});
