import { describe,expect,it } from "vitest";
import { EngineTable } from "@arena/engine-adapter";
import { projectForAgent } from "@arena/projector";
import { ACTION_JSON_SCHEMA,promptSpec,buildMessages,agentIdentity } from "@arena/ai";
import { TableActor } from "../src/table/TableActor";
import { FakeScheduler } from "../src/table/scheduler";
import { DEFAULT_TABLE_CONFIG,type HandEndRecord } from "../src/table/types";
import { planExperiment,canonical,digest,rotationsPerBlock } from "../src/benchmark/plan";
import { analyzeResults,clusterInterval,type ResultRow } from "../src/benchmark/statistics";
import { matchProgress,championshipOutcome,seriesState,type MatchState } from "../src/championship/state";
import { Harness,ai,human } from "./helpers";
import { headsUpConfig,elimination } from "./heads-up-helpers";
import { MASTER } from "./benchmark-helpers";

describe("heads-up through the existing TableActor and adapter",()=>{
  it("alternates the button/SB, acts button-first preflop and BB-first postflop, and conserves every hand",()=>{
    const h=new Harness({maxSeats:2,smallBlind:1,bigBlind:2,buyIn:1000}).withAis([0,1]);h.actor.start();h.playHands(12);h.actor.stop();
    for(let i=0;i<12;i++) {
      const start=h.handsStarted[i]!;
      expect(start.smallBlindSeat).toBe(start.buttonSeat);expect(start.bigBlindSeat).toBe(1-start.buttonSeat);
      if(i)expect(start.buttonSeat).toBe(1-h.handsStarted[i-1]!.buttonSeat);
      const events=h.events.filter(e=>e.handId===start.handId).map(e=>e.event);
      expect(events.find(e=>e.type==="TurnStarted")).toMatchObject({seat:start.buttonSeat,street:"preflop"});
      const flop=events.findIndex(e=>e.type==="StreetDealt"&&e.street==="flop");expect(flop).toBeGreaterThan(0);
      expect(events.slice(flop).find(e=>e.type==="TurnStarted")).toMatchObject({seat:start.bigBlindSeat,street:"flop"});
    }
    expect(h.handsEnded.every(h=>h.participants.reduce((n,p)=>n+p.net,0)===0)).toBe(true);
  });
  it("rejects illegal/stale actions and leaks neither opponent cards nor identity",()=>{
    const h=new Harness({maxSeats:2}).withAis([0,1]);h.actor.start();
    const t=h.actor.openTurn!,src=h.actor.projectionSource(),view=projectForAgent(src,t.seat);
    expect(h.actor.submitAction(t.seat,{kind:"raise",amount:-1},{source:"model",turnId:t.turnId})).toMatchObject({ok:false});
    expect(h.actor.openTurn!.turnId).toBe(t.turnId);
    expect(h.actor.submitAction(t.seat,{kind:"call"},{source:"model",turnId:"stale"})).toMatchObject({ok:false});
    const text=JSON.stringify(buildMessages(view,"heads-up-cash"));
    for(const card of src.seats.find(s=>s.seat!==t.seat)!.holeCards!)expect(text).not.toContain(card);
    expect(text).not.toContain("vendor/model");expect(text).toContain("heads-up");expect(text).not.toContain("six-handed");
    expect(h.actor.requestSeat(0,human("intruder"))).toMatchObject({ok:false});h.actor.stop();
  });
  it("handles unequal all-ins, unmatched-chip returns and split pots without a side-pot engine fork",()=>{
    let splits=0;
    for(let n=1;n<=120;n++) {
      const table=new EngineTable({smallBlind:1,bigBlind:2,maxSeats:2});table.sit(0,"short",7,0);table.sit(1,"deep",41,0);
      const events=table.startHand(`allin-${n}`,n.toString(16).padStart(64,"0"),1);
      while(table.handInProgress) {
        const legal=table.legalActions()!;
        events.push(...table.act(legal.seat,legal.raise||legal.bet?{kind:"all_in"}:legal.call?{kind:"call"}:{kind:"check"},"model",2));
      }
      const end=events.map(e=>e.event).find(e=>e.type==="HandEnded")!;
      if(end.type!=="HandEnded")throw new Error("missing end");
      expect(end.stacks.reduce((n,p)=>n+p.stack,0)).toBe(48);expect(end.net.reduce((n,p)=>n+p.amount,0)).toBe(0);
      expect(end.stacks.find(p=>p.seat===1)!.stack).toBeGreaterThanOrEqual(34);
      expect(events.some(e=>e.event.type==="StreetDealt"&&e.event.street==="river")).toBe(true);
      if(end.net.every(p=>p.amount===0))splits++;
    }
    expect(splits).toBeGreaterThan(0);
  });
  it("reconstructs a verified boundary with new blinds/button and never rebuys an eliminated entrant",()=>{
    const scheduler=new FakeScheduler();let n=0;let result:HandEndRecord|undefined;
    const actor=new TableActor({...DEFAULT_TABLE_CONFIG,maxSeats:2,tableId:"boundary",name:"boundary",smallBlind:20,bigBlind:40,aiAutoRebuy:false,interHandMs:1},{scheduler,initialStacks:[3,17],initialBlinds:{buttonSeat:1,smallBlindSeat:1,bigBlindSeat:0},ids:()=>`boundary-${n++}`,seeds:()=>"01".repeat(32)});
    actor.setSeatPolicy(0,{refill:ai(0),claimable:false});actor.setSeatPolicy(1,{refill:ai(1),claimable:false});
    let hands=0;actor.subscribe({handStarted:r=>{expect(r.buttonSeat).toBe(1);expect(r.smallBlind).toBe(20);expect(r.participants.map(p=>p.startStack)).toEqual([3,17]);},handEnded:r=>{hands++;result=r;queueMicrotask(()=>actor.stop());}});
    actor.start();expect(result!.participants.reduce((n,p)=>n+p.endStack,0)).toBe(20);expect(hands).toBe(1);actor.stop();
    expect(()=>new TableActor({...DEFAULT_TABLE_CONFIG,maxSeats:2,tableId:"bad",name:"bad"},{scheduler,initialStacks:[0,20]})).toThrow(/snapshot/);
  });
  it("permanently eliminates a busted seat even if the actor reaches another boundary",()=>{
    for(let seed=1;seed<50;seed++) {
      const scheduler=new FakeScheduler();let ids=0,hands=0,sessions=0,topups=0,eliminated=false;
      const actor=new TableActor({...DEFAULT_TABLE_CONFIG,maxSeats:2,tableId:"permanent",name:"permanent",smallBlind:1,bigBlind:2,buyIn:20,aiAutoRebuy:false,elimination:true,interHandMs:1},{scheduler,initialStacks:[1,1],ids:()=>`id-${ids++}`,seeds:()=>seed.toString(16).padStart(64,"0")});
      actor.subscribe({handEnded:r=>{hands++;eliminated=r.participants.some(p=>p.endStack===0);},sessionOpened:()=>{sessions++;},sessionToppedUp:()=>{topups++;}});
      actor.setSeatPolicy(0,{refill:ai(0)});actor.setSeatPolicy(1,{refill:ai(1)});actor.start();
      if(eliminated) {
        scheduler.advance(100);expect(hands).toBe(1);expect(sessions).toBe(2);expect(topups).toBe(0);expect(actor.tableStatus).toBe("waiting");
        expect(actor.requestSeat(0,human("intruder"))).toMatchObject({ok:false});actor.stop();return;
      }
      actor.stop();
    }
    throw new Error("No non-split fixture found");
  });
});

describe("heads-up manifests and championship state",()=>{
  it("plans paired, balanced cash hands and immutable round-robin best-of schedules",()=>{
    const c=headsUpConfig(undefined,2,3),m=planExperiment(c,MASTER);
    expect(canonical(planExperiment(c,MASTER))).toBe(canonical(m));expect(m.schedule).toHaveLength(6);expect(rotationsPerBlock(m)).toBe(2);
    for(let b=0;b<3;b++)expect(m.schedule.filter(t=>t.block===b).map(t=>t.seats)).toEqual([[c.agents[0]!.id,c.agents[1]!.id],[c.agents[1]!.id,c.agents[0]!.id]]);
    const rr=planExperiment(headsUpConfig(elimination("round-robin",3),3,10),MASTER);
    expect(rr.matches).toHaveLength(9);expect(rr.schedule).toHaveLength(90);
    expect(new Set(rr.matches!.map(m=>`${m.pair}:${m.game}`)).size).toBe(9);
    for(const match of rr.matches!)expect(match.trials.map(i=>rr.schedule[i]!.button)).toEqual(Array.from({length:10},(_,i)=>(rr.schedule[match.trials[0]!]!.button!+i)%2));
    expect(()=>planExperiment({...c,championship:{...elimination(),bestOf:2}},MASTER)).toThrow();
    const p=promptSpec("heads-up-elimination");expect(p.system).toContain("no rebuys");expect(digest([p.system,ACTION_JSON_SCHEMA])).toHaveLength(64);
  });
  it("advances blinds only from completed hands, ends on zero chips, and refuses a hand-limit chip-leader title",()=>{
    const m=planExperiment(headsUpConfig(elimination(),2,4),MASTER),match=m.matches![0]!;
    const rows:ResultRow[]=m.schedule.map(t=>({index:t.index,block:t.block,status:"pending",result:null}));
    let p=matchProgress(m,match,rows);expect(p.boundary).toMatchObject({stacks:[20,20],smallBlind:1,bigBlind:2});
    const hand=(index:number,ends:number[],starts:number[])=>{
      const t=m.schedule[index]!,level=index<2?{smallBlind:1,bigBlind:2}:{smallBlind:2,bigBlind:4};
      rows[index]={index,block:t.block,status:"complete",result:{version:1,status:"complete",handId:t.handId,rated:true,reasons:[],decisions:[],button:t.button,...level,participants:t.seats.map((id,seat)=>({agentId:id,modelId:agentIdentity(m.config.agents[seat]!).modelId,configHash:digest(m.config.agents[seat]),seat,sessionId:`s${index}-${seat}`,net:ends[seat]!-starts[seat]!,startStack:starts[seat],endStack:ends[seat],flags:{seat,vpip:false,pfr:false,sawFlop:false,wentToShowdown:false,wonAtShowdown:false,postflop:{bets:0,raises:0,calls:0,checks:0,folds:0}}}))}};
    };
    hand(0,[21,19],[20,20]);hand(1,[22,18],[21,19]);p=matchProgress(m,match,rows);expect(p.boundary).toMatchObject({stacks:[22,18],smallBlind:2,bigBlind:4});
    hand(2,[40,0],[22,18]);p=matchProgress(m,match,rows);expect(p.result).toMatchObject({status:"complete",winner:match.agents[0],hands:3});
    hand(2,[23,17],[22,18]);hand(3,[24,16],[23,17]);expect(matchProgress(m,match,rows).result).toMatchObject({status:"invalid",winner:null,reasons:["hand-limit-without-elimination"]});
    rows[1]!.result!.rated=false;expect(matchProgress(m,match,rows).result!.status).toBe("invalid");
  });
  it("completes best-of-N early and separates championship standings/ties from strength rankings",()=>{
    const m=planExperiment(headsUpConfig(elimination("best-of",3),2,2),MASTER),id=m.config.agents[0]!.id;
    const matches:MatchState[]=m.matches!.map(x=>({index:x.index,status:x.index<2?"complete":"pending",result:x.index<2?{status:"complete",winner:id,hands:1,net:{},stacks:{},reasons:[]}:null}));
    expect(seriesState(m,matches,0)).toMatchObject({complete:true,winner:id});expect(championshipOutcome(m,matches)).toMatchObject({status:"complete",winner:id,rankings:null});
    const rr=planExperiment(headsUpConfig(elimination("round-robin"),3,2),MASTER);
    const states=rr.matches!.map((x,i)=>({index:i,status:"complete",result:{status:"complete" as const,winner:i===1?x.agents[1]:x.agents[0],hands:1,net:{},stacks:{},reasons:[]}}));
    const tied=championshipOutcome(rr,states);expect(tied.status).toBe("complete");expect(tied.winner).toBeNull();expect(tied.leaders).toHaveLength(3);
  });
  it("uses pairs as uncertainty units and withholds elimination strength intervals",()=>{
    const m=planExperiment(headsUpConfig(undefined,2,2),MASTER);expect(analyzeResults(m,[]).uncertaintyUnit).toBe("paired-two-rotation-block");
    const e=planExperiment(headsUpConfig(elimination(),2,2),MASTER),r=analyzeResults(e,[]);expect(r.agents.every(a=>a.bbPer100===null&&a.ci95BbPer100===null)).toBe(true);expect(r.rankings).toBeNull();
  });
  it("computes heads-up cash uncertainty from 90 paired blocks rather than 180 correlated hands",()=>{
    const m=planExperiment(headsUpConfig(undefined,2,90),MASTER);
    const rows:ResultRow[]=m.schedule.map(t=>({index:t.index,block:t.block,status:"complete",result:{version:1,status:"complete",handId:t.handId,rated:true,reasons:[],decisions:[],participants:t.seats.map((id,seat)=>{const a=m.config.agents.find(a=>a.id===id)!;return {agentId:id,modelId:agentIdentity(a).modelId,configHash:digest(a),seat,sessionId:`s${t.index}-${seat}`,net:(id===m.config.agents[0]!.id?1:-1)*t.block*2,flags:{seat,vpip:true,pfr:false,sawFlop:true,wentToShowdown:true,wonAtShowdown:false,postflop:{bets:1,raises:0,calls:1,checks:0,folds:0}}};})}}));
    const report=analyzeResults(m,rows);expect(report.ratedBlocks).toBe(90);expect(report.agents[0]!.hands).toBe(180);expect(report.agents[0]!.bbPer100).toBe(4450);
    expect(report.agents[0]!.ci95BbPer100).toEqual(clusterInterval(Array.from({length:90},(_,i)=>i*100)));
    expect(report.pairedComparisons[0]!.ci95).toEqual(clusterInterval(Array.from({length:90},(_,i)=>i*200)));expect(report.rankings).toBeNull();
  });
});
