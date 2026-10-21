import {fork} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import {afterEach,describe,expect,it} from "vitest";
import {asc,eq,sql} from "drizzle-orm";
import {connect,schema,type ArenaDb} from "@arena/db";
import {createTestDatabase,testDatabaseAvailable} from "@arena/db/testing";
import {EngineTable} from "@arena/engine-adapter";
import type {RecordedRequest} from "@arena/mock-openrouter";
import {HAND_EVENT_TYPES,type HandEvent} from "@arena/protocol";
import {digest,planExperiment,type ExperimentConfig,type ExperimentManifest} from "../src/benchmark/plan";
import {ExperimentStore} from "../src/benchmark/store";
import {experimentReport} from "../src/benchmark/statistics";
import {runChampionship,championshipReport} from "../src/championship/director";
import {PostgresBudget} from "../src/accounting/PostgresBudget";
import {tournamentProgress} from "../src/championship/tournament";
import {replayStoredHand} from "../src/recording/replay";
import {MASTER,SEED_KEY} from "./benchmark-helpers";
import {headsUpConfig,elimination} from "./heads-up-helpers";
import {blindShove,loose,passive,selective,shove,sitAndGoConfig} from "./sit-and-go-helpers";
import {agentIdentity} from "@arena/ai";

const available=await testDatabaseAvailable(),cleanup:(()=>Promise<unknown>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
const ledger=(totalNano:number)=>({version:2 as const,totalNano,spentNano:0,reportedNano:0,unreportedNano:0,reservedTotalNano:0,overrunNano:0,requests:0,refused:0});
async function setup(config:ExperimentConfig,master=MASTER,h?:Awaited<ReturnType<typeof createTestDatabase>>,accountNano=5e9) {
  if(!h){h=await createTestDatabase();const db=h;cleanup.push(()=>db.drop());await PostgresBudget.importLedger(h.db,ledger(accountNano),config.budget.accountId);}
  const manifest=planExperiment(config,master),store=new ExperimentStore(h.db);await store.create(manifest,master,SEED_KEY);
  return {h,manifest,store};
}
interface Outcome {status:string;certification:string|null;official:boolean;winner:string|null;standings:{agentId:string;place:number;shared:boolean;startStack:number|null}[]|null;diagnostic:{champion:string;placements:unknown[]}|null;eliminations:{hand:number;agents:string[];startStacks:Record<string,number>}[];hands:number;reasons:string[];rankings:null}
const outcome=async(db:ArenaDb,id:string)=>{const r=await championshipReport(db,id);return {r,o:r.outcome as Outcome};};
const expireLease=(db:ArenaDb,id:string)=>db.execute(sql`UPDATE table_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE key=${`benchmark:${id}`}`);
const canonical=(v:unknown):string=>JSON.stringify(v,(_k,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:1)):x);
/** Drizzle wraps PostgreSQL errors; the trigger's own message is the cause. */
async function failure(p:Promise<unknown>):Promise<string> {
  try{await p;}catch(e){const err=e as {message:string;cause?:{message?:string}};return err.cause?.message??err.message;}
  throw new Error("expected the statement to be refused");
}
const record=(policy:{behavior:(r:RecordedRequest)=>unknown},seen:RecordedRequest[])=>({behavior:(r:RecordedRequest)=>{seen.push(r);return policy.behavior(r);}}) as typeof selective;

/**
 * Accounting invariants every terminal tournament must satisfy. An interrupted one may carry exactly one
 * uncertain request: Phase 1 recovery charges its whole hold (never less), and it stays unattributed.
 */
async function reconciled(db:ArenaDb,id:string,interrupted=false) {
  const {accounting}=await experimentReport(db,id);
  expect(accounting.heldNano).toBe(0);
  if(!interrupted)expect(accounting).toMatchObject({missingDecisionAudits:0,unattributedOrInterruptedCostNano:0,recoveredNano:0});
  else {
    expect(accounting.missingDecisionAudits).toBeLessThanOrEqual(1);
    expect(accounting.unattributedOrInterruptedCostNano).toBeGreaterThanOrEqual(accounting.recoveredNano);
    expect(accounting.unattributedOrInterruptedCostNano).toBeLessThanOrEqual(accounting.chargedNano);
  }
  const settled=await db.execute<{n:string}>(sql`SELECT coalesce(sum(r.settled_nano),0)::text AS n FROM budget_requests r JOIN budget_sessions s ON s.id=r.session_id WHERE s.experiment_id=${id}`);
  expect(Number(settled.rows[0]!.n)).toBe(accounting.chargedNano);
  const open=await db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM budget_sessions WHERE experiment_id=${id} AND NOT closed`);expect(open.rows[0]!.n).toBe(0);
  return accounting;
}
/**
 * Re-drive one continuous six-seat engine table (fixed blinds) with the revealed seeds and recorded actions.
 * Only the first hand is forced (the committed button); afterwards the table rotates itself, so this checks
 * every stored per-hand position, event and stack against what a single continuous table would have done.
 */
async function continuousDifferential(db:ArenaDb,manifest:ExperimentManifest,handIds:string[]) {
  const c=manifest.config,table=new EngineTable({smallBlind:c.rules.smallBlind,bigBlind:c.rules.bigBlind,maxSeats:6});
  for(let s=0;s<6;s++)table.sit(s,`p${s}`,c.rules.stack,0);
  const differences:string[]=[];
  for(const [i,handId] of handIds.entries()) {
    const [hand]=await db.select().from(schema.hands).where(eq(schema.hands.id,handId));
    const stored=(await db.select().from(schema.handEvents).where(eq(schema.handEvents.handId,handId)).orderBy(asc(schema.handEvents.seq))).filter(e=>e.visibility==="public").map(e=>e.payload as HandEvent).filter(e=>HAND_EVENT_TYPES.has(e.type));
    const emitted=table.startHand(handId,hand!.seed!,0,i===0?{blinds:{buttonSeat:hand!.buttonSeat,smallBlindSeat:hand!.smallBlindSeat,bigBlindSeat:hand!.bigBlindSeat!}}:{}).filter(e=>e.visibility.kind==="public").map(e=>e.event);
    for(const e of stored)if(e.type==="ActionTaken")emitted.push(...table.act(e.seat,e.action==="bet"||e.action==="raise"?{kind:e.action,amount:e.streetBet}:{kind:e.action},e.source,0).filter(x=>x.visibility.kind==="public").map(x=>x.event));
    // The hand number is each table's own counter (a fresh single-hand table always deals hand 1).
    const strip=(e:HandEvent)=>e.type==="HandStarted"?{...e,handNo:0}:e;
    const a=stored.map(strip).map(canonical),b=emitted.map(strip).map(canonical);
    if(canonical(a)!==canonical(b))differences.push(`hand ${i}: events differ`);
    for(const p of await db.select().from(schema.handParticipants).where(eq(schema.handParticipants.handId,handId)))
      if((table.view().seats.find(s=>s.seat===p.seatNo)?.stack??0)!==p.endStack)differences.push(`hand ${i}: seat ${p.seatNo} stack differs`);
    for(const s of table.view().seats)if(s.stack===0)table.stand(s.playerId,0);
  }
  return differences;
}

describe.skipIf(!available)("six-max sit-and-go tournaments (disposable PostgreSQL, mock inference)",()=>{
  it("plays a certified tournament to exactly one champion with durable standings, replay and reconciled accounting",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig());const seen:RecordedRequest[]=[];
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:record(selective,seen)});
    const {r,o}=await outcome(h.db,manifest.id);
    expect(r.persistedStatus).toBe("complete");
    expect(o).toMatchObject({status:"complete",certification:"certified",official:true,reasons:[],diagnostic:null,rankings:null});
    expect(o.standings).toHaveLength(6);expect(o.standings!.filter(s=>s.place===1)).toEqual([expect.objectContaining({agentId:o.winner})]);
    // Later eliminations finish higher; every place equals one plus the number of entrants who finished strictly ahead.
    for(const s of o.standings!)expect(s.place).toBe(1+o.standings!.filter(x=>x.place<s.place).length);
    expect(o.eliminations.reduce((n,e)=>n+e.agents.length,0)).toBe(5);expect(o.eliminations.map(e=>e.hand)).toEqual([...o.eliminations.map(e=>e.hand)].sort((a,b)=>a-b));
    // Durable rows: the published match/championship hashes verify, and unplayed slots were retired without play.
    const [root]=await h.db.select().from(schema.championships).where(eq(schema.championships.experimentId,manifest.id));expect(root!.resultHash).toBe(digest(root!.result));
    const rows=await store.results(manifest.id),played=rows.filter(x=>x.status==="complete");
    expect(played).toHaveLength(o.hands);expect(rows.slice(o.hands).every(x=>x.result?.reasons[0]==="not-played:eliminated")).toBe(true);
    // Blind progression by completed hands, survivors only, exact stack carry, no refills or top-ups, AI only.
    let alive=6;
    for(const [i,x] of played.entries()) {
      const res=x.result!,level=[...manifest.config.championship!.levels].reverse().find(l=>l.afterHands<=i)!;
      expect(res).toMatchObject({rated:true,smallBlind:level.smallBlind,bigBlind:level.bigBlind});
      expect(res.participants).toHaveLength(alive);
      if(i)expect(Object.fromEntries(res.participants.map(p=>[p.agentId,p.startStack]))).toEqual(Object.fromEntries(played[i-1]!.result!.participants.filter(p=>p.endStack!>0).map(p=>[p.agentId,p.endStack])));
      expect(res.participants.reduce((n,p)=>n+p.endStack!,0)).toBe(alive===6?120:res.participants.reduce((n,p)=>n+p.startStack!,0));
      alive-=res.participants.filter(p=>p.endStack===0).length;
      expect(await replayStoredHand(h.db,res.handId)).toMatchObject({identical:true,seedVerified:true});
    }
    const sessions=await h.db.execute<{n:number;humans:number;topped:number}>(sql`SELECT count(*)::int AS n,count(*) FILTER (WHERE s.occupant_kind<>'ai')::int AS humans,
      count(*) FILTER (WHERE s.buy_in_total<>p.start_stack)::int AS topped FROM seat_sessions s JOIN hand_participants p ON p.seat_session_id=s.id JOIN benchmark_trials t ON t.table_id=s.table_id WHERE t.experiment_id=${manifest.id}`);
    expect(sessions.rows[0]).toEqual({n:played.reduce((n,x)=>n+x.result!.participants.length,0),humans:0,topped:0});
    const unrated=await h.db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM ai_decisions d JOIN hands x ON x.id=d.hand_id JOIN benchmark_trials t ON t.table_id=x.table_id WHERE t.experiment_id=${manifest.id} AND NOT d.rated`);expect(unrated.rows[0]!.n).toBe(0);
    const tables=await h.db.execute<{max:number}>(sql`SELECT DISTINCT (a.config->>'maxSeats')::int AS max FROM arena_tables a JOIN benchmark_trials t ON t.table_id=a.id WHERE t.experiment_id=${manifest.id}`);expect(tables.rows).toEqual([{max:6}]);
    // Agents see only their own view: tournament prompt, no model identities, seeds or experiment identity.
    const prompts=seen.map(q=>JSON.stringify(q.body.messages));expect(prompts.length).toBe(r.benchmark.accounting.requests);
    expect(prompts.every(p=>p.includes("sit-and-go tournament")&&p.includes("6-max NLHE"))).toBe(true);
    for(const secret of [manifest.id,MASTER,SEED_KEY,...manifest.config.agents.map(a=>agentIdentity(a).modelId)])expect(prompts.some(p=>p.includes(secret))).toBe(false);
    // Accounting: every request settled at the mock price and attributed to the actual participant.
    const accounting=await reconciled(h.db,manifest.id);expect(accounting.chargedNano).toBe(accounting.requests*100000);
    expect(Math.round(r.benchmark.agents.reduce((n,a)=>n+a.accountedCostUsd,0)*1e9)).toBe(accounting.chargedNano);
    // Repeating a completed tournament changes neither its result nor its spend.
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:selective});
    const again=await outcome(h.db,manifest.id);expect(again.o).toEqual(o);expect(again.r.benchmark.accounting).toEqual(accounting);
    await expect(h.db.execute(sql`UPDATE championship_matches SET result='{}'::jsonb WHERE experiment_id=${manifest.id}`)).rejects.toThrow();
    await expect(h.db.execute(sql`DELETE FROM championships WHERE experiment_id=${manifest.id}`)).rejects.toThrow();
    console.log(JSON.stringify({tournament:"certified",hands:o.hands,eliminations:o.eliminations.map(e=>[e.hand,...Object.values(e.startStacks)]),standings:o.standings!.map(s=>`${s.place}:${s.agentId}`),requests:accounting.requests,chargedNano:accounting.chargedNano,heldNano:accounting.heldNano}));
  });
  it("matches a continuous engine table for every recorded hand of a fixed-blind tournament",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig(400,{},[{afterHands:0,smallBlind:1,bigBlind:2}]));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:loose});
    const played=(await store.results(manifest.id)).filter(x=>x.status==="complete").map(x=>x.result!.handId),{o}=await outcome(h.db,manifest.id);
    // Fixed blinds never force all-ins, so completion depends on the deck; the comparison needs only bust-outs.
    expect(["complete","invalid"]).toContain(o.status);expect(o.eliminations.length).toBeGreaterThan(1);
    expect(await continuousDifferential(h.db,manifest,played)).toEqual([]);await reconciled(h.db,manifest.id);
    console.log(JSON.stringify({continuousDifferential:"recorded",hands:played.length,eliminations:o.eliminations.map(e=>[e.hand,...Object.values(e.startStacks)]),differences:0}));
  });
  it("ranks same-hand bust-outs by starting stack and shares places between equal stacks",async()=>{
    // Decks follow the experiment ID, so search a fixed list of masters until both kinds of same-hand bust-out occur,
    // and check the placement rule on every elimination event seen on the way.
    let unequal:string|undefined,equal:string|undefined,checked=0;
    for(let i=0;i<10&&!(unequal&&equal);i++)for(const policy of [blindShove,shove]) {
      const master=(0x40+i).toString(16).repeat(32),t=await setup({...sitAndGoConfig(),budget:{...sitAndGoConfig().budget,authorizationId:`phase4-bust-${i}-${policy===shove}`}},master);
      await runChampionship(t.h.db,t.manifest.id,{seedKey:SEED_KEY,mock:policy});await reconciled(t.h.db,t.manifest.id);
      const {o}=await outcome(t.h.db,t.manifest.id);expect(o.certification).toBe("certified");
      const place=(id:string)=>o.standings!.find(s=>s.agentId===id)!;
      for(const e of o.eliminations) {
        const survivors=6-o.eliminations.filter(x=>x.hand<=e.hand).reduce((n,x)=>n+x.agents.length,0);
        for(const x of e.agents) {
          const better=e.agents.filter(y=>e.startStacks[y]!>e.startStacks[x]!).length,ties=e.agents.filter(y=>e.startStacks[y]===e.startStacks[x]!).length;
          expect(place(x)).toMatchObject({place:survivors+1+better,shared:ties>1,eliminatedInHand:e.hand,startStack:e.startStacks[x]});checked++;
        }
        const stacks=new Set(Object.values(e.startStacks));
        if(e.agents.length>1&&stacks.size>1)unequal??=`master ${master.slice(0,2)} hand ${e.hand}: ${JSON.stringify(e.startStacks)} -> ${e.agents.map(x=>place(x).place).join("/")}`;
        if(e.agents.length>1&&stacks.size<e.agents.length)equal??=`master ${master.slice(0,2)} hand ${e.hand}: ${JSON.stringify(e.startStacks)} -> ${e.agents.map(x=>place(x).place).join("/")}`;
      }
    }
    expect(unequal).toBeDefined();expect(equal).toBeDefined();
    console.log(JSON.stringify({sameHandBustOuts:{unequal,equal,placementsChecked:checked}}));
  });
  it("never crowns a chip leader when the hand cap is reached with several survivors",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig(6));
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:passive});
    const {r,o}=await outcome(h.db,manifest.id);
    expect(r.persistedStatus).toBe("invalid");expect(o).toMatchObject({status:"invalid",winner:null,standings:null,diagnostic:null,official:false,reasons:["hand-limit-without-elimination"]});
    expect((await store.results(manifest.id)).every(x=>x.status==="complete")).toBe(true);await reconciled(h.db,manifest.id);
  });
  it("keeps corrected and timed-out decisions as an uncertified, diagnostic-only outcome",async()=>{
    // The first request of every hand (the mock restarts per single-hand table; the first preflop actor nearly
    // always has a raise range) answers below the legal minimum (clamped: "corrected"); the model in seat 1
    // always answers after its deadline (fallback_timeout). Everyone else plays normally.
    const c=sitAndGoConfig();c.rules.timeoutMs=100;const {h,manifest}=await setup(c);
    const seat=(q:RecordedRequest)=>Number(/You: Seat (\d)/.exec(q.body.messages.at(-1)?.content??"")?.[1]);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>q.n===1&&seat(q)!==1?{kind:"out_of_range"}:seat(q)===1?{kind:"slow",delayMs:400,then:{kind:"legal"}}:selective.behavior(q)}});
    const {r,o}=await outcome(h.db,manifest.id);
    expect(r.persistedStatus).toBe("complete");
    expect(o).toMatchObject({status:"complete",certification:"uncertified",official:false,winner:null,standings:null,rankings:null});
    expect(manifest.config.agents.map(a=>a.id)).toContain(o.diagnostic!.champion);expect(o.diagnostic!.placements).toHaveLength(6);
    expect(r.benchmark.agents.some(a=>a.correctionRate!>0)).toBe(true);expect(r.benchmark.agents.some(a=>(a.categories.timeout??0)>0)).toBe(true);
    const match=r.matches[0]!.result as unknown as {uncertifiedTrials:number[];placements:unknown};expect(match.uncertifiedTrials.length).toBeGreaterThan(0);expect(match.placements).toBeNull();
    await reconciled(h.db,manifest.id);
  });
  it("invalidates a tournament with a provider identity failure and plays no further hands",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig());
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>q.n===4?{kind:"mismatch",servedModel:"wrong/model"}:selective.behavior(q)}});
    const {r,o}=await outcome(h.db,manifest.id);expect(r.persistedStatus).toBe("invalid");expect(o).toMatchObject({winner:null,standings:null,diagnostic:null});
    const rows=await store.results(manifest.id),played=rows.filter(x=>x.status==="complete");
    expect(played.at(-1)!.result!.reasons).toContain("provider-mismatch");expect(rows.slice(played.length).every(x=>x.result?.reasons[0]==="not-played:invalid-tournament")).toBe(true);
    await reconciled(h.db,manifest.id);
  });
  it("resumes at durable boundaries to exactly the outcome of an uninterrupted run",async()=>{
    const whole=await setup(sitAndGoConfig());await runChampionship(whole.h.db,whole.manifest.id,{seedKey:SEED_KEY,mock:selective});
    const stepped=await setup(sitAndGoConfig());
    // Stop at uneven boundaries (2, 3, 5, 8 completed hands) before resuming to the end.
    const total=(await outcome(whole.h.db,whole.manifest.id)).o.hands;expect(total).toBeGreaterThan(8);
    for(const n of [2,1,2,3])await runChampionship(stepped.h.db,stepped.manifest.id,{seedKey:SEED_KEY,maxHands:n,mock:selective});
    expect((await stepped.store.results(stepped.manifest.id)).filter(x=>x.status==="complete")).toHaveLength(8);
    expect((await outcome(stepped.h.db,stepped.manifest.id)).r.persistedStatus).toBe("running");
    await runChampionship(stepped.h.db,stepped.manifest.id,{seedKey:SEED_KEY,mock:selective});
    const a=await outcome(whole.h.db,whole.manifest.id),b=await outcome(stepped.h.db,stepped.manifest.id);
    expect(b.o).toEqual(a.o);
    // Wall-clock latency differs between runs, and buildTrialResult (Phase 2) lists decisions in database order,
    // so compare each hand's decisions as a set; everything else must be identical.
    const hashes=async(t:typeof whole)=>(await t.store.results(t.manifest.id)).map(x=>x.result&&digest({...x.result,decisions:x.result.decisions.map(d=>canonical({...d,latencyMs:0})).sort()}));
    expect(await hashes(stepped)).toEqual(await hashes(whole));
    expect((await reconciled(stepped.h.db,stepped.manifest.id)).requests).toBe((await reconciled(whole.h.db,whole.manifest.id)).requests);
  });
  it("admits exactly one director for concurrent starts of the same tournament",async()=>{
    const {h,manifest}=await setup(sitAndGoConfig());
    const slow={behavior:(q:RecordedRequest)=>({kind:"slow" as const,delayMs:5,then:selective.behavior(q)})};
    const results=await Promise.allSettled([0,1,2].map(()=>runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:slow})));
    const refused=results.filter(x=>x.status==="rejected");
    expect(refused.length).toBe(2);for(const x of refused)expect(String((x as PromiseRejectedResult).reason)).toMatch(/already owned/);
    const {o}=await outcome(h.db,manifest.id);expect(o.certification).toBe("certified");
    const dup=await h.db.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM (SELECT decision_key FROM budget_requests r JOIN budget_sessions s ON s.id=r.session_id WHERE s.experiment_id=${manifest.id} GROUP BY decision_key HAVING count(*)>1) x`);
    expect(dup.rows[0]!.n).toBe(0);await reconciled(h.db,manifest.id);
  });
  it("keeps each tournament's cap and the shared account exact when separate tournaments run concurrently",async()=>{
    // Each decision reserves its model's estimate (0.75M-6.3M nanodollars here) and settles at the 100k mock price,
    // so an 8M cap admits roughly 17-70 decisions: it runs out partway through a tournament of 100+ decisions.
    const first=await setup(sitAndGoConfig(80,{budget:{...sitAndGoConfig().budget,authorizationId:"phase4-a",capNano:8_000_000,perDecisionNano:8_000_000}}),MASTER,undefined,2e9);
    const second=await setup(sitAndGoConfig(80,{budget:{...sitAndGoConfig().budget,authorizationId:"phase4-b"}}),"44".repeat(32),first.h);
    await Promise.all([runChampionship(first.h.db,first.manifest.id,{seedKey:SEED_KEY,mock:selective}),runChampionship(second.h.db,second.manifest.id,{seedKey:SEED_KEY,mock:shove})]);
    const a=await outcome(first.h.db,first.manifest.id),b=await outcome(second.h.db,second.manifest.id);
    expect(a.r.persistedStatus).toBe("invalid");expect(a.o).toMatchObject({winner:null,standings:null});
    expect(b.o).toMatchObject({status:"complete",certification:"certified"});
    const ca=await reconciled(first.h.db,first.manifest.id),cb=await reconciled(second.h.db,second.manifest.id);
    expect(ca.chargedNano).toBeLessThanOrEqual(8_000_000);expect(ca.requests).toBeGreaterThan(5);
    // The exhausted tournament stopped at the hand whose decisions were refused, rather than finishing on fallbacks.
    const last=(await first.store.results(first.manifest.id)).filter(x=>x.status==="complete").at(-1)!.result!;
    expect(last.decisions.some(d=>d.source==="fallback_budget")).toBe(true);expect(a.o.reasons).toContain("infrastructure-fallback");
    const [account]=(await first.h.db.execute<{spent:string;open:number}>(sql`SELECT a.spent_nano::text AS spent,(SELECT count(*)::int FROM budget_requests r WHERE r.account_id=a.id AND r.settled_nano IS NULL) AS open FROM budget_accounts a WHERE a.id=${"test-benchmark"}`)).rows;
    expect(Number(account!.spent)).toBe(ca.chargedNano+cb.chargedNano);expect(account!.open).toBe(0);
  });
  it("stops a budget-exhausted tournament without inference or a champion",async()=>{
    const c=sitAndGoConfig();c.budget.capNano=1;c.budget.perDecisionNano=1;const {h,manifest}=await setup(c);let requests=0;
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>{requests++;return selective.behavior(q);}}});
    const {r,o}=await outcome(h.db,manifest.id);expect(r.persistedStatus).toBe("invalid");expect(o.winner).toBeNull();expect(requests).toBe(0);
    expect(r.benchmark.accounting).toMatchObject({heldNano:0,chargedNano:0,requests:0});
  });
  it("reconciles a SIGKILL mid-tournament exactly once, keeps earlier hands, and publishes no champion",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig());
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:4,mock:selective});const before=(await experimentReport(h.db,manifest.id)).accounting;
    const child=fork(join(import.meta.dirname,"fixtures/championship-worker.ts"),[],{execArgv:["--import","tsx"],env:{PATH:process.env.PATH,PHASE3_DB:h.url,PHASE3_ID:manifest.id,PHASE3_KEY:SEED_KEY},stdio:["ignore","ignore","ignore","ipc"]});cleanup.push(async()=>{child.kill("SIGKILL");});
    await Promise.race([once(child,"message"),once(child,"exit").then(()=>{throw new Error("worker exited");}),new Promise((_,reject)=>setTimeout(()=>reject(new Error("worker timeout")),15000).unref())]);
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY})).rejects.toThrow(/already owned/);
    const held=(await experimentReport(h.db,manifest.id)).accounting.heldNano;expect(held).toBeGreaterThan(0);
    const exited=once(child,"exit");child.kill("SIGKILL");await exited;await expireLease(h.db,manifest.id);
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    const {r,o}=await outcome(h.db,manifest.id);expect(r.persistedStatus).toBe("invalid");expect(o).toMatchObject({winner:null,standings:null,diagnostic:null});
    const rows=await store.results(manifest.id);expect(rows.slice(0,4).every(x=>x.status==="complete"&&x.result!.rated)).toBe(true);expect(rows[4]!.result!.reasons).toEqual(["interrupted-trial"]);
    const after=await reconciled(h.db,manifest.id,true);expect(after).toMatchObject({recoveredNano:held,requests:before.requests+1});
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});expect((await experimentReport(h.db,manifest.id)).accounting).toEqual(after);
  });
  it("stops after ownership becomes uncertain and never sends the next request",async()=>{
    const {h,manifest}=await setup(sitAndGoConfig());let requests=0,expired:Promise<unknown>|undefined;
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:2,mock:selective});const base=(await experimentReport(h.db,manifest.id)).accounting.requests;
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;expired=expireLease(h.db,manifest.id).then(()=>undefined);return {kind:"slow",delayMs:150,then:{kind:"legal"}};}}})).rejects.toThrow(/recover/);
    await expired;expect(requests).toBe(1);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    expect((await outcome(h.db,manifest.id)).r.persistedStatus).toBe("invalid");expect((await reconciled(h.db,manifest.id,true)).requests).toBe(base+1);
  });
  it("stops on a real database outage, keeps the reservation, and recovers without duplicate dispatch",async()=>{
    const {h,manifest}=await setup(sitAndGoConfig());const admin=connect(process.env.TEST_DATABASE_ADMIN_URL!);cleanup.push(()=>admin.close());
    const name=new URL(h.url).pathname.slice(1);if(!/^arena_test_[0-9a-f]+$/.test(name))throw new Error("not disposable");
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:2,mock:selective});const base=(await experimentReport(h.db,manifest.id)).accounting.requests;
    let requests=0,dispatched!:()=>void;const first=new Promise<void>(res=>{dispatched=res;});
    const running=runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:()=>{requests++;dispatched();return {kind:"slow",delayMs:200,then:{kind:"legal"}};}}}).then(()=>false,()=>true);await first;
    try{await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS false`);await admin.db.execute(sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${name}`);expect(await running).toBe(true);expect(requests).toBe(1);}
    finally{await admin.db.execute(sql`ALTER DATABASE ${sql.identifier(name)} WITH ALLOW_CONNECTIONS true`);}
    await expireLease(h.db,manifest.id);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    expect((await outcome(h.db,manifest.id)).r.persistedStatus).toBe("invalid");expect((await reconciled(h.db,manifest.id,true)).requests).toBe(base+1);
  });
  it("blocks inference on a recording failure mid-tournament and recovers to an invalid result",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig());let requests=0;
    await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:3,mock:selective});
    await h.db.execute(sql`CREATE FUNCTION fail_sng_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected recording outage'; END $$`);
    await h.db.execute(sql`CREATE TRIGGER fail_sng_record BEFORE INSERT ON hand_events FOR EACH ROW EXECUTE FUNCTION fail_sng_record()`);
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:{behavior:q=>{requests++;return selective.behavior(q);}}})).rejects.toThrow(/recover/);expect(requests).toBe(0);
    await h.db.execute(sql`DROP TRIGGER fail_sng_record ON hand_events`);await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0});
    expect((await outcome(h.db,manifest.id)).o).toMatchObject({status:"invalid",winner:null});
    expect((await store.results(manifest.id)).filter(x=>x.status==="complete")).toHaveLength(3);await reconciled(h.db,manifest.id,true);
  });
  it("publishes a durably finished tournament after publication failures without more inference",async()=>{
    for(const target of ["championship_matches","championships"]) {
      const {h,manifest}=await setup(sitAndGoConfig());
      await h.db.execute(sql.raw(`CREATE FUNCTION fail_sng_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='complete' THEN RAISE EXCEPTION 'injected publication outage'; END IF; RETURN NEW; END $$`));
      await h.db.execute(sql.raw(`CREATE TRIGGER fail_sng_publish BEFORE UPDATE ON ${target} FOR EACH ROW EXECUTE FUNCTION fail_sng_publish()`));
      await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:selective})).rejects.toThrow();
      const before=(await experimentReport(h.db,manifest.id)).accounting;expect(before.requests).toBeGreaterThan(0);
      await h.db.execute(sql.raw(`DROP TRIGGER fail_sng_publish ON ${target}`));await runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,maxHands:0,mock:{behavior:()=>{throw new Error("no inference expected");}}});
      const {r,o}=await outcome(h.db,manifest.id);expect(r.persistedStatus).toBe("complete");expect(o.certification).toBe("certified");expect(r.benchmark.accounting).toEqual(before);
    }
  });
  it("migration 0008 refuses premature, unaccounted or unofficial publications and still allows recovery",async()=>{
    const {h,manifest}=await setup(sitAndGoConfig());const id=manifest.id;
    await runChampionship(h.db,id,{seedKey:SEED_KEY,maxHands:2,mock:selective});
    const fake=(status:string,extra:object={})=>canonical({status,winner:null,hands:2,net:{},stacks:{},reasons:[],certification:"certified",eliminations:[],placements:[],diagnostic:null,uncertifiedTrials:[],...extra});
    const set=(table:"championship_matches"|"championships",status:string,result:string)=>h.db.execute(sql`UPDATE ${sql.identifier(table)} SET status=${status},result=${result}::jsonb,result_hash=md5(${result}) WHERE experiment_id=${id}`);
    // A tournament still in progress: pending hand slots and a running match.
    expect(await failure(set("championship_matches","complete",fake("complete",{winner:"agent-0"})))).toMatch(/unfinished, interrupted or ineligible/);
    expect(await failure(set("championships","complete",fake("complete")))).toMatch(/before every match is validly terminal/);
    // Uncertified and invalid results can never name a champion or publish standings.
    expect(await failure(set("championship_matches","complete",fake("complete",{certification:"uncertified",winner:"agent-0",placements:null})))).toMatch(/cannot publish a champion or standings/);
    expect(await failure(set("championship_matches","invalid",fake("invalid",{certification:null,winner:"agent-0",placements:null})))).toMatch(/only a complete result can name a winner/);
    expect(await failure(set("championship_matches","invalid",fake("invalid",{certification:null,placements:[{place:1}]})))).toMatch(/cannot publish a champion or standings/);
    expect(await failure(set("championship_matches","complete",fake("complete",{certification:"provisional",placements:null})))).toMatch(/certified or uncertified/);
    // Recovery publications remain possible.
    await expect(set("championship_matches","invalid",fake("invalid",{certification:null,placements:null,reasons:["operator-test"]}))).resolves.toBeDefined();
    // Uncertified publication is a sit-and-go concept only; heads-up championships keep the strict Phase 3 shape.
    const hu=await setup({...headsUpConfig(elimination(),2,20),budget:{...headsUpConfig(elimination(),2,20).budget,authorizationId:"phase4-heads-up"}},MASTER,h);
    await runChampionship(h.db,hu.manifest.id,{seedKey:SEED_KEY,maxHands:0});
    const huResult=canonical({status:"complete",winner:null,hands:0,net:{},stacks:{},reasons:[],certification:"uncertified",placements:null});
    expect(await failure(h.db.execute(sql`UPDATE championship_matches SET status='complete',result=${huResult}::jsonb,result_hash=md5(${huResult}) WHERE experiment_id=${hu.manifest.id} AND match_no=0`))).toMatch(/only a sit-and-go tournament can be uncertified/);
  });
  it("migration 0008 refuses a genuine result over an invalid recording and accepts it once the recording is valid",async()=>{
    const {h,manifest,store}=await setup(sitAndGoConfig());
    await h.db.execute(sql.raw(`CREATE FUNCTION hold_sng_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='complete' THEN RAISE EXCEPTION 'held'; END IF; RETURN NEW; END $$`));
    await h.db.execute(sql.raw(`CREATE TRIGGER hold_sng_publish BEFORE UPDATE ON championship_matches FOR EACH ROW EXECUTE FUNCTION hold_sng_publish()`));
    await expect(runChampionship(h.db,manifest.id,{seedKey:SEED_KEY,mock:selective})).rejects.toThrow();
    await h.db.execute(sql.raw(`DROP TRIGGER hold_sng_publish ON championship_matches`));
    const result=tournamentProgress(manifest,manifest.matches![0]!,await store.results(manifest.id)).result!;expect(result.certification).toBe("certified");
    const table=manifest.schedule[2]!.tableId,publish=()=>h.db.execute(sql`UPDATE championship_matches SET status='complete',result=${canonical(result)}::jsonb,result_hash=${digest(result)} WHERE experiment_id=${manifest.id} AND match_no=0`);
    await h.db.execute(sql`UPDATE arena_tables SET recording_status='invalid',invalid_reason='operator test' WHERE id=${table}`);
    expect(await failure(publish())).toMatch(/invalid recording or open accounting/);
    await h.db.execute(sql`UPDATE arena_tables SET recording_status='valid',invalid_reason=NULL WHERE id=${table}`);
    await expect(publish()).resolves.toBeDefined();
  });
});
