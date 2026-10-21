import {fork} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import {afterEach,describe,expect,it} from "vitest";
import {asc,eq,sql} from "drizzle-orm";
import {schema,type ArenaDb} from "@arena/db";
import {createTestDatabase,testDatabaseAvailable} from "@arena/db/testing";
import {estimatePromptTokens,promptHash} from "@arena/ai";
import type {RecordedRequest} from "@arena/mock-openrouter";
import type {HandEvent} from "@arena/protocol";
import {digest,planExperiment,type ExperimentConfig} from "../src/benchmark/plan";
import {ExperimentStore} from "../src/benchmark/store";
import {experimentReport} from "../src/benchmark/statistics";
import {runChampionship,championshipReport} from "../src/championship/director";
import {auditDecisionSnapshots} from "../src/championship/audit";
import {tournamentProgress} from "../src/championship/tournament";
import {PostgresBudget} from "../src/accounting/PostgresBudget";
import {replayStoredHand} from "../src/recording/replay";
import {MASTER,SEED_KEY} from "./benchmark-helpers";
import {contextConfig,selective,sitAndGoConfig} from "./sit-and-go-helpers";
import {agentIdentity} from "@arena/ai";

const available=await testDatabaseAvailable(),cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
async function setup(config:ExperimentConfig,master=MASTER) {
  const h=await createTestDatabase();cleanup.push(()=>h.drop());
  await PostgresBudget.importLedger(h.db,{version:2,totalNano:5e9,spentNano:0,reportedNano:0,unreportedNano:0,reservedTotalNano:0,overrunNano:0,requests:0,refused:0},config.budget.accountId);
  const manifest=planExperiment(config,master),store=new ExperimentStore(h.db);await store.create(manifest,master,SEED_KEY);
  return {h,manifest,store};
}
type Outcome={status:string;certification:string|null;winner:string|null;hands:number;reasons:string[]};
const outcome=async(db:ArenaDb,id:string)=>{const r=await championshipReport(db,id);return {r,o:r.outcome as Outcome};};
const capture=(seen:RecordedRequest[],policy=selective)=>({behavior:(q:RecordedRequest)=>{seen.push(q);return policy.behavior(q);}}) as typeof selective;
const userText=(q:RecordedRequest)=>q.body.messages.at(-1)!.content;
async function reconciled(db:ArenaDb,id:string,interrupted=false) {
  const {accounting:a}=await experimentReport(db,id);
  expect(a.heldNano).toBe(0);
  if(!interrupted)expect(a).toMatchObject({missingDecisionAudits:0,unattributedOrInterruptedCostNano:0,recoveredNano:0});
  const open=await db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM budget_sessions WHERE experiment_id=${id} AND NOT closed`);expect(open.rows[0]!.n).toBe(0);
  return a;
}
const CARD=/^[2-9TJQKA][shdc]$/;

describe.skipIf(!available)("tournament context in six-max sit-and-go play (disposable PostgreSQL, mock inference)",()=>{
  it("shows every agent the authoritative hand number and context, verifiably, and nothing private",async()=>{
    const {h,manifest,store}=await setup(contextConfig()),seen:RecordedRequest[]=[];
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:capture(seen)});
    const {r,o}=await outcome(h.db,manifest.id);
    expect(o).toMatchObject({status:"complete",certification:"certified",reasons:[]});
    const rows=await store.results(manifest.id),played=rows.filter(x=>x.status==="complete");expect(played).toHaveLength(o.hands);

    // 1. Hand-level context: recorded per hand and equal to an independent recomputation from the prefix.
    for(const [i,row] of played.entries()) {
      const prefix=rows.map(x=>x.index>=row.index?{...x,status:"pending",result:null}:x),{boundary}=tournamentProgress(manifest,manifest.matches![0]!,prefix);
      const c=boundary!.context!;
      expect(row.result!.context).toEqual({schema:"tournament-context-v1",digest:digest(c)});
      expect(c).toMatchObject({handNumber:i+1,remaining:row.result!.participants.length,eliminated:6-row.result!.participants.length,level:{smallBlind:row.result!.smallBlind,bigBlind:row.result!.bigBlind}});
      expect(c.standings.map(s=>[s.seat,s.stack])).toEqual([...row.result!.participants].sort((a,b)=>b.startStack!-a.startStack!||a.seat-b.seat).map(p=>[p.seat,p.startStack]));
      expect(c.headsUp).toBe(row.result!.participants.length===2);
      expect(await replayStoredHand(h.db,row.result!.handId)).toMatchObject({identical:true,seedVerified:true});
    }

    // 2. Per-decision snapshots, verified separately: every captured prompt's hash is a stored decision-audit
    //    hash, and replaying each hand through the live code path rebuilds every stored decision prompt.
    const decisions=await h.db.execute<{prompt_hash:string;prompt_version:string}>(sql`SELECT d.prompt_hash,d.prompt_version FROM ai_decisions d JOIN hands x ON x.id=d.hand_id JOIN benchmark_trials t ON t.table_id=x.table_id WHERE t.experiment_id=${manifest.id}`);
    expect(decisions.rows.length).toBe(seen.length);expect(decisions.rows.every(d=>d.prompt_version==="six-max-tournament-v2")).toBe(true);
    expect(seen.map(q=>promptHash(q.body.messages as never)).sort()).toEqual(decisions.rows.map(d=>d.prompt_hash).sort());
    const audit=await auditDecisionSnapshots(h.db,manifest.id);
    expect(audit).toMatchObject({hands:o.hands,decisions:seen.length,verified:seen.length,mismatches:[]});

    // 3. What the prompts said: the tournament hand number, equal public context within a hand, nothing private.
    const holes=new Map<number,Map<number,string[]>>(),boards=new Map<number,string[]>();
    for(const [i,row] of played.entries()) {
      const events=(await h.db.select().from(schema.handEvents).where(eq(schema.handEvents.handId,row.result!.handId)).orderBy(asc(schema.handEvents.seq))).map(e=>e.payload as HandEvent);
      holes.set(i+1,new Map(events.flatMap(e=>e.type==="HoleCardsDealt"?[[e.seat,[...e.cards]] as const]:[])));
      boards.set(i+1,events.filter(e=>e.type==="StreetDealt").at(-1)?.type==="StreetDealt"?(events.filter(e=>e.type==="StreetDealt").at(-1) as Extract<HandEvent,{type:"StreetDealt"}>).board:[]);
    }
    const publicLines=new Map<number,Set<string>>();let last=0;
    const secrets=[manifest.id,MASTER,SEED_KEY,...manifest.schedule.map(t=>t.commitment),...manifest.config.agents.flatMap(a=>[a.id,agentIdentity(a).modelId])];
    for(const q of seen) {
      const text=userText(q),lines=text.split("\n"),n=Number(/^HAND #(\d+) /.exec(lines[0]!)![1]);
      expect(lines[1]).toMatch(new RegExp(`^TOURNAMENT: sit-and-go hand #${n} \\|`));expect(n).toBeGreaterThanOrEqual(last);last=n;
      publicLines.set(n,(publicLines.get(n)??new Set()).add([lines[1],lines[2],lines[3]!.replace(" (you)",""),lines[4]].join("\n")));
      const seat=Number(/You: Seat (\d)/.exec(text)![1]),own=holes.get(n)!.get(seat)!,final=boards.get(n)!;
      const board=(/^Board: (.*)$/m.exec(text)![1]!).split(" ").filter(x=>CARD.test(x));
      expect(final.slice(0,board.length)).toEqual(board);
      for(const token of text.split(/[\s,;:()|]+/))if(CARD.test(token))expect([...own,...board]).toContain(token);
      for(const secret of secrets)expect(JSON.stringify(q.body.messages)).not.toContain(secret);
      for(const [other,cards] of holes.get(n)!)if(other!==seat)for(const c of cards)expect(text.split(/[\s,;:()|]+/)).not.toContain(c);
    }
    // Hands where the blinds alone put everyone all-in have no decisions, so no prompt; every other hand was prompted.
    const decided=await h.db.execute<{trial:number}>(sql`SELECT DISTINCT t.trial_index AS trial FROM ai_decisions d JOIN hands x ON x.id=d.hand_id JOIN benchmark_trials t ON t.table_id=x.table_id WHERE t.experiment_id=${manifest.id} ORDER BY 1`);
    expect([...publicLines.keys()]).toEqual(decided.rows.map(x=>x.trial+1));expect(last).toBeLessThanOrEqual(o.hands);
    expect([...publicLines.values()].every(s=>s.size===1)).toBe(true);

    const accounting=await reconciled(h.db,manifest.id);expect(accounting.chargedNano).toBe(accounting.requests*100000);
    // Repeating the finished tournament changes nothing.
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:selective});
    expect((await outcome(h.db,manifest.id)).o).toEqual(o);expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(accounting);
    console.log(JSON.stringify({contextTournament:"certified",hands:o.hands,decisions:audit.decisions,auditVerified:audit.verified,requests:accounting.requests,chargedNano:accounting.chargedNano,heldNano:accounting.heldNano}));
  });
  it("detects a decision audit that does not match the rebuilt snapshot",async()=>{
    const {h,manifest}=await setup(contextConfig());
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:3,mock:selective});
    const before=await auditDecisionSnapshots(h.db,manifest.id);expect(before.mismatches).toEqual([]);expect(before.verified).toBeGreaterThan(0);
    await h.db.execute(sql`UPDATE ai_decisions SET prompt_hash='0000000000000000' WHERE id=(SELECT d.id FROM ai_decisions d JOIN hands x ON x.id=d.hand_id JOIN benchmark_trials t ON t.table_id=x.table_id WHERE t.experiment_id=${manifest.id} LIMIT 1)`);
    const after=await auditDecisionSnapshots(h.db,manifest.id);
    expect(after.verified).toBe(before.verified-1);expect(after.mismatches).toHaveLength(1);expect(after.mismatches[0]).toMatch(/prompt differs/);
  });
  it("resumes to the same contexts, prompts and outcome as an uninterrupted run",async()=>{
    const whole=await setup(contextConfig()),stepped=await setup(contextConfig());
    const a:RecordedRequest[]=[],b:RecordedRequest[]=[];
    await runChampionship(whole.h.db,whole.manifest.id,{seedKey:SEED_KEY,mock:capture(a)});
    for(const n of [2,1,3])await runChampionship(stepped.h.db,stepped.manifest.id,{seedKey:SEED_KEY,maxHands:n,mock:capture(b)});
    expect((await stepped.store.results(stepped.manifest.id)).filter(x=>x.status==="complete")).toHaveLength(6);
    await runChampionship(stepped.h.db,stepped.manifest.id,{seedKey:SEED_KEY,mock:capture(b)});
    expect((await outcome(stepped.h.db,stepped.manifest.id)).o).toEqual((await outcome(whole.h.db,whole.manifest.id)).o);
    const contexts=async(t:typeof whole)=>(await t.store.results(t.manifest.id)).map(x=>x.result?.context?.digest??null);
    expect(await contexts(stepped)).toEqual(await contexts(whole));
    expect(b.map(userText)).toEqual(a.map(userText));
    expect((await auditDecisionSnapshots(stepped.h.db,stepped.manifest.id)).mismatches).toEqual([]);
    expect((await reconciled(stepped.h.db,stepped.manifest.id)).requests).toBe((await reconciled(whole.h.db,whole.manifest.id)).requests);
  });
  it("keeps the three certification outcomes unchanged under the context prompt",async()=>{
    const seat=(q:RecordedRequest)=>Number(/You: Seat (\d)/.exec(userText(q))?.[1]);
    const c=contextConfig();c.rules.timeoutMs=100;const u=await setup(c);
    await runChampionship(u.h.db,u.manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>q.n===1&&seat(q)!==1?{kind:"out_of_range"}:seat(q)===1?{kind:"slow",delayMs:400,then:{kind:"legal"}}:selective.behavior(q)}});
    expect((await outcome(u.h.db,u.manifest.id)).o).toMatchObject({status:"complete",certification:"uncertified",winner:null});
    expect((await auditDecisionSnapshots(u.h.db,u.manifest.id)).mismatches).toEqual([]);
    const bad=await setup(contextConfig());
    await runChampionship(bad.h.db,bad.manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>q.n===4?{kind:"mismatch",servedModel:"wrong/model"}:selective.behavior(q)}});
    expect((await outcome(bad.h.db,bad.manifest.id)).o).toMatchObject({status:"invalid",winner:null});
    const broke=await setup({...contextConfig(),budget:{...contextConfig().budget,capNano:1,perDecisionNano:1}});
    await runChampionship(broke.h.db,broke.manifest.id,{seedKey:SEED_KEY,mock:selective});
    expect((await outcome(broke.h.db,broke.manifest.id)).o).toMatchObject({status:"invalid",winner:null});
    for(const t of [u,bad,broke])await reconciled(t.h.db,t.manifest.id);
  });
  it("recovers a SIGKILL mid-tournament without a champion and keeps earlier snapshots verifiable",async()=>{
    const {h,manifest,store}=await setup(contextConfig());
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:3,mock:selective});
    const child=fork(join(import.meta.dirname,"fixtures/championship-worker.ts"),[],{execArgv:["--import","tsx"],env:{PATH:process.env.PATH,PHASE3_DB:h.url,PHASE3_ID:manifest.id,PHASE3_KEY:SEED_KEY},stdio:["ignore","ignore","ignore","ipc"]});cleanup.push(async()=>{child.kill("SIGKILL");});
    await Promise.race([once(child,"message"),once(child,"exit").then(()=>{throw new Error("worker exited");}),new Promise((_,reject)=>setTimeout(()=>reject(new Error("worker timeout")),15000).unref())]);
    const exited=once(child,"exit");child.kill("SIGKILL");await exited;
    await h.db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${manifest.id}`}`);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    expect((await outcome(h.db,manifest.id)).o).toMatchObject({status:"invalid",winner:null});
    const rows=await store.results(manifest.id);expect(rows.slice(0,3).every(x=>x.status==="complete"&&x.result!.context)).toBe(true);expect(rows[3]!.result!.reasons).toEqual(["interrupted-trial"]);
    const audit=await auditDecisionSnapshots(h.db,manifest.id);expect(audit.hands).toBe(3);expect(audit.mismatches).toEqual([]);
    const a=await reconciled(h.db,manifest.id,true);expect(a.recoveredNano).toBeGreaterThan(0);
  });
  it("keeps v1 tournaments exactly as in Phase 4 and measures the v2 prompt cost",async()=>{
    const one=await setup(sitAndGoConfig()),two=await setup(contextConfig()),a:RecordedRequest[]=[],b:RecordedRequest[]=[];
    await runChampionship(one.h.db,one.manifest.id,{seedKey:SEED_KEY,mock:capture(a)});
    await runChampionship(two.h.db,two.manifest.id,{seedKey:SEED_KEY,mock:capture(b)});
    // v1: no context anywhere, every prompt is the Phase 4 text (each single-hand table says HAND #1), still verifiable.
    expect((await one.store.results(one.manifest.id)).every(x=>!x.result?.context)).toBe(true);
    expect(a.every(q=>!userText(q).includes("TOURNAMENT:")&&userText(q).startsWith("HAND #1 "))).toBe(true);
    expect((await outcome(one.h.db,one.manifest.id)).o.certification).toBe("certified");
    const v1audit=await auditDecisionSnapshots(one.h.db,one.manifest.id);expect(v1audit.mismatches).toEqual([]);expect(v1audit.verified).toBe(a.length);
    const versions=await one.h.db.execute<{v:string}>(sql`SELECT DISTINCT prompt_version AS v FROM ai_decisions`);expect(versions.rows).toEqual([{v:"six-max-tournament-v1"}]);
    // The context prompt is longer; the per-request reservation is sized from the actual prompt.
    const tokens=(xs:RecordedRequest[])=>xs.reduce((n,q)=>n+estimatePromptTokens(q.body.messages as never),0)/xs.length;
    const reserved=async(db:ArenaDb,id:string)=>Number((await db.execute<{n:string}>(sql`SELECT avg(r.reserved_nano)::bigint::text AS n FROM budget_requests r JOIN budget_sessions s ON s.id=r.session_id WHERE s.experiment_id=${id}`)).rows[0]!.n);
    const cost={v1PromptTokens:Math.round(tokens(a)),v2PromptTokens:Math.round(tokens(b)),v1AvgReservedNano:await reserved(one.h.db,one.manifest.id),v2AvgReservedNano:await reserved(two.h.db,two.manifest.id)};
    expect(cost.v2PromptTokens).toBeGreaterThan(cost.v1PromptTokens);
    for(const t of [one,two])await reconciled(t.h.db,t.manifest.id);
    console.log(JSON.stringify({promptCost:cost}));
  });
});
