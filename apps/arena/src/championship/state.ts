import type { ExperimentManifest, MatchPlan } from "../benchmark/plan";
import type { HandBoundary } from "../benchmark/runner";
import type { ResultRow } from "../benchmark/statistics";

export interface MatchResult { status:"complete"|"invalid"|"not_needed";winner:string|null;hands:number;net:Record<string,number>;stacks:Record<string,number>;reasons:string[] }
export interface MatchState { index:number;status:string;result:MatchResult|null }
export function blindLevel(manifest:ExperimentManifest, completed:number) {
  const c=manifest.config.championship;if(!c)throw new Error("Not a championship");
  return c.levels.filter(l=>l.afterHands<=completed).at(-1)!;
}

/** Derive advancement only from a contiguous, immutable, strictly eligible hand prefix. */
export function matchProgress(manifest:ExperimentManifest, match:MatchPlan, rows:ResultRow[]):{result:MatchResult|null;next:number|null;boundary:HandBoundary|null} {
  const elimination=manifest.config.championship!.mode==="elimination";
  const net=Object.fromEntries(match.agents.map(id=>[id,0])),stacks=Object.fromEntries(match.agents.map(id=>[id,manifest.config.rules.stack]));
  let hands=0,winner:string|null=null;
  const finish=(status:MatchResult["status"],reasons:string[]=[])=>({result:{status,winner:status==="complete"?winner:null,hands,net,stacks,reasons},next:null,boundary:null});
  for(const index of match.trials) {
    const row=rows.find(r=>r.index===index),t=manifest.schedule[index]!;
    if(row?.status==="pending") {
      if(winner)return finish("complete");
      const level=elimination?blindLevel(manifest,hands):manifest.config.championship!.levels[0]!;
      return {result:null,next:index,boundary:{stacks:t.seats.map(id=>elimination?stacks[id]!:manifest.config.rules.stack),button:t.button??0,smallBlind:level.smallBlind,bigBlind:level.bigBlind}};
    }
    if(winner) {
      if(row?.status==="invalid" && row.result?.reasons[0]?.startsWith("not-played:"))continue;
      return finish("invalid",["played-after-elimination"]);
    }
    const r=row?.result;
    if(row?.status!=="complete" || !r?.rated || r.reasons.length || r.participants.length!==2 || new Set(r.participants.map(p=>p.agentId)).size!==2)return finish("invalid",["incomplete-or-ineligible-hand"]);
    const level=elimination?blindLevel(manifest,hands):manifest.config.championship!.levels[0]!;
    if(r.button!==t.button || r.smallBlind!==level.smallBlind || r.bigBlind!==level.bigBlind)return finish("invalid",["blind-schedule-mismatch"]);
    for(const p of r.participants) {
      if(!match.agents.includes(p.agentId) || t.seats[p.seat]!==p.agentId || p.startStack!==(elimination?stacks[p.agentId]:manifest.config.rules.stack) || !Number.isSafeInteger(p.endStack) || p.endStack!<0 || p.endStack!-p.startStack! !==p.net)return finish("invalid",["stack-snapshot-mismatch"]);
      net[p.agentId]!+=p.net;stacks[p.agentId]=p.endStack!;
    }
    if(r.participants.reduce((n,p)=>n+p.net,0)!==0 || Object.values(net).reduce((n,x)=>n+x,0)!==0)return finish("invalid",["chip-conservation"]);
    hands++;
    if(elimination) {
      if(Object.values(stacks).reduce((n,x)=>n+x,0)!==2*manifest.config.rules.stack)return finish("invalid",["chip-conservation"]);
      const alive=match.agents.filter(id=>stacks[id]!>0);
      if(alive.length===1)winner=alive[0]!;
      if(alive.length===0)return finish("invalid",["no-surviving-entrant"]);
    }
  }
  if(elimination)return winner?finish("complete"):finish("invalid",["hand-limit-without-elimination"]);
  winner=net[match.agents[0]]!>net[match.agents[1]]!?match.agents[0]:net[match.agents[1]]!>net[match.agents[0]]!?match.agents[1]:null;
  return finish("complete");
}

export function seriesState(manifest:ExperimentManifest,matches:MatchState[],pair:number) {
  const plan=manifest.matches!.filter(m=>m.pair===pair),agents=plan[0]!.agents,needed=Math.floor(manifest.config.championship!.bestOf/2)+1;
  const games=matches.filter(m=>plan.some(p=>p.index===m.index)),completed=games.filter(m=>m.status==="complete");
  const wins=Object.fromEntries(agents.map(id=>[id,completed.filter(m=>m.result?.winner===id).length]));
  const winner=agents.find(id=>wins[id]!>=needed)??null;
  return {agents,wins,winner,invalid:games.some(m=>m.status==="invalid"),complete:winner!==null||completed.length===plan.length};
}

export function championshipOutcome(manifest:ExperimentManifest,matches:MatchState[]) {
  const pairs=[...new Set(manifest.matches!.map(m=>m.pair))],series=pairs.map(p=>seriesState(manifest,matches,p));
  const standings=manifest.config.agents.map(a=>({agentId:a.id,points:0,seriesWins:0,seriesLosses:0,seriesDraws:0,matchWins:matches.filter(m=>m.status==="complete"&&m.result?.winner===a.id).length}));
  for(const s of series.filter(s=>s.complete&&!s.invalid))for(const id of s.agents) {
    const row=standings.find(r=>r.agentId===id)!;
    if(s.winner===id){row.seriesWins++;row.points++;}else if(s.winner){row.seriesLosses++;}else{row.seriesDraws++;row.points+=.5;}
  }
  standings.sort((a,b)=>b.points-a.points||a.agentId.localeCompare(b.agentId));
  const invalid=series.some(s=>s.invalid),complete=!invalid&&series.every(s=>s.complete);
  const leaders=complete?standings.filter(s=>s.points===standings[0]!.points).map(s=>s.agentId):[];
  return {status:invalid?"invalid" as const:complete?"complete" as const:"running" as const,winner:leaders.length===1?leaders[0]!:null,leaders,standings,series,
    classification:"championship-title-not-model-strength-ranking",simulated:true,rankings:null};
}
