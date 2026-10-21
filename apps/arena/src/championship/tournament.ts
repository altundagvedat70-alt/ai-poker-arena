import { digest, type ExperimentManifest, type MatchPlan } from "../benchmark/plan";
import type { HandBoundary } from "../benchmark/runner";
import type { ResultRow } from "../benchmark/statistics";
import { buildHandContext, CONTEXT_SCHEMA, tournamentContextEnabled, type EliminationRecord } from "./context";
import { nextPositions, type HandPositions } from "./positions";
import { blindLevel, type MatchResult, type MatchState } from "./state";

/**
 * Decision-quality reasons. The hand was still played, recorded and replay-verified, so the game is
 * faithful, but strict-v1 cannot certify it. Every other reason (recording, replay, configuration,
 * conservation, humans, provider identity) means the outcome itself cannot be trusted.
 */
const UNCERTIFIED_REASONS = new Set(["corrected", "timeout", "fallback"]);
/**
 * Fallbacks caused by the agent itself: too slow, or unusable output after retries. A budget refusal or a
 * provider/transport error is infrastructure, never the competitor's play, so it invalidates the tournament
 * (a budget failure must not decide who wins, even diagnostically).
 */
const AGENT_FALLBACKS = new Set(["fallback_timeout", "fallback_invalid"]);

export interface Placement { agentId:string;place:number;shared:boolean;eliminatedInHand:number|null;startStack:number|null }
export interface Elimination { hand:number;trial:number;agents:string[];startStacks:Record<string,number> }
export interface TournamentResult extends MatchResult {
  certification:"certified"|"uncertified"|null;
  eliminations:Elimination[];
  /** Official finishing order: certified tournaments only. */
  placements:Placement[]|null;
  /** An uncertified tournament's outcome, kept for diagnosis and never published as standings. */
  diagnostic:{champion:string;placements:Placement[]}|null;
  uncertifiedTrials:number[];
}

/** Derive the tournament from a contiguous prefix of immutable hand results; never from live state. */
export function tournamentProgress(manifest:ExperimentManifest,match:MatchPlan,rows:ResultRow[]):{result:TournamentResult|null;next:number|null;boundary:HandBoundary|null} {
  const seats=manifest.schedule[match.trials[0]!]!.seats,start=manifest.config.rules.stack,total=seats.length*start;
  const stacks:Record<string,number>=Object.fromEntries(seats.map(id=>[id,start])),net:Record<string,number>=Object.fromEntries(seats.map(id=>[id,0]));
  const eliminations:Elimination[]=[],uncertifiedTrials:number[]=[],placed:Record<string,Placement>={},history:EliminationRecord[]=[];
  // v2 prompts receive the hand-start context; it is rebuilt here from the same prefix for every hand.
  const withContext=tournamentContextEnabled(manifest),contextNow=()=>buildHandContext(manifest,seats,stacks,hands,history);
  let hands=0,previous:HandPositions|null=null,champion:string|null=null;
  const finish=(status:"complete"|"invalid",reasons:string[]=[])=>{
    const certification=status==="complete"?uncertifiedTrials.length?"uncertified" as const:"certified" as const:null;
    const placements=status==="complete"?seats.map(id=>placed[id]!).sort((a,b)=>a.place-b.place||a.agentId.localeCompare(b.agentId)):null;
    const result:TournamentResult={status,winner:certification==="certified"?champion:null,hands,net,stacks,reasons,certification,eliminations,
      placements:certification==="certified"?placements:null,diagnostic:certification==="uncertified"?{champion:champion!,placements:placements!}:null,uncertifiedTrials};
    return {result,next:null,boundary:null};
  };
  if(seats.length!==6 || match.agents.length!==6 || seats.some(id=>!match.agents.includes(id)) || match.initialButton===undefined)return finish("invalid",["seat-assignment-mismatch"]);
  for(const index of match.trials) {
    const row=rows.find(r=>r.index===index),t=manifest.schedule[index]!;
    if(champion) {
      if(row?.status==="pending" || (row?.status==="invalid" && row.result?.reasons[0]?.startsWith("not-played:")))continue;
      return finish("invalid",["played-after-elimination"]);
    }
    if(t.seats.some((id,seat)=>seats[seat]!==id))return finish("invalid",["seat-assignment-mismatch"]);
    const alive=seats.flatMap((id,seat)=>stacks[id]!>0?[seat]:[]),level=blindLevel(manifest,hands);
    const positions=nextPositions(seats.length,alive,previous,match.initialButton);
    if(row?.status==="pending")return {result:null,next:index,boundary:{stacks:seats.map(id=>stacks[id]!),button:positions.buttonSeat,smallBlind:level.smallBlind,bigBlind:level.bigBlind,positions,...(withContext?{context:contextNow()}:{})}};
    const r=row?.result;
    if(row?.status!=="complete" || r?.status!=="complete")return finish("invalid",["incomplete-or-interrupted-hand"]);
    const integrity=r.reasons.filter(x=>!UNCERTIFIED_REASONS.has(x));
    if(integrity.length || r.rated!==(r.reasons.length===0))return finish("invalid",["ineligible-hand",...integrity]);
    if(r.decisions.some(d=>(d.category==="fallback"||d.category==="timeout") && !AGENT_FALLBACKS.has(d.source)))return finish("invalid",["ineligible-hand","infrastructure-fallback"]);
    if(!r.rated)uncertifiedTrials.push(index);
    if(r.participants.length!==alive.length || new Set(r.participants.map(p=>p.seat)).size!==alive.length || r.participants.some(p=>!alive.includes(p.seat)))return finish("invalid",["participant-mismatch"]);
    const p0=r.positions;
    if(r.smallBlind!==level.smallBlind || r.bigBlind!==level.bigBlind || !p0 || r.button!==positions.buttonSeat || p0.buttonSeat!==positions.buttonSeat || p0.smallBlindSeat!==positions.smallBlindSeat || p0.bigBlindSeat!==positions.bigBlindSeat)return finish("invalid",["blind-schedule-mismatch"]);
    // The recorded hand-start context must be exactly what this prefix implies (and absent without a v2 prompt).
    if(withContext?r.context?.schema!==CONTEXT_SCHEMA || r.context.digest!==digest(contextNow()):r.context!==undefined)return finish("invalid",["context-mismatch"]);
    const startStacks:Record<string,number>={};
    for(const p of r.participants) {
      if(seats[p.seat]!==p.agentId || p.startStack!==stacks[p.agentId] || !Number.isSafeInteger(p.endStack) || p.endStack!<0 || (p.endStack!-p.startStack!)!==p.net)return finish("invalid",["stack-snapshot-mismatch"]);
      startStacks[p.agentId]=p.startStack!;net[p.agentId]!+=p.net;stacks[p.agentId]=p.endStack!;
    }
    if(r.participants.reduce((n,p)=>n+p.net,0)!==0 || Object.values(stacks).reduce((n,x)=>n+x,0)!==total)return finish("invalid",["chip-conservation"]);
    hands++;
    const busted=r.participants.filter(p=>p.endStack===0).map(p=>p.agentId),survivors=alive.length-busted.length;
    if(survivors<1)return finish("invalid",["no-surviving-entrant"]);
    // Same-hand eliminations finish by starting stack; equal starting stacks share the better place.
    for(const id of busted) {
      const better=busted.filter(o=>startStacks[o]!>startStacks[id]!).length,equal=busted.filter(o=>startStacks[o]===startStacks[id]).length;
      placed[id]={agentId:id,place:survivors+1+better,shared:equal>1,eliminatedInHand:hands,startStack:startStacks[id]!};
      history.push({hand:hands,agentId:id,place:survivors+1+better,shared:equal>1});
    }
    if(busted.length)eliminations.push({hand:hands,trial:index,agents:[...busted].sort(),startStacks:Object.fromEntries(busted.map(id=>[id,startStacks[id]!]))});
    previous={buttonSeat:p0.buttonSeat,smallBlindSeat:p0.smallBlindSeat,bigBlindSeat:p0.bigBlindSeat!,dealt:alive.length};
    if(survivors===1) {
      champion=seats.find(id=>stacks[id]!>0)!;
      placed[champion]={agentId:champion,place:1,shared:false,eliminatedInHand:null,startStack:null};
    }
  }
  return champion?finish("complete"):finish("invalid",["hand-limit-without-elimination"]);
}

/** Only a certified tournament has a champion and standings. Never a model-strength ranking. */
export function tournamentOutcome(manifest:ExperimentManifest,matches:MatchState[]) {
  if(manifest.config.championship?.format!=="sit-and-go")throw new Error("Not a sit-and-go tournament");
  const m=matches.find(x=>x.index===0),r=(m?.result??null) as TournamentResult|null;
  const status=m?.status==="complete"?"complete" as const:m?.status==="invalid"?"invalid" as const:"running" as const;
  const certification=status==="complete"?r!.certification:null,official=certification==="certified";
  return {status,format:"sit-and-go" as const,certification,official,winner:official?r!.winner:null,standings:official?r!.placements:null,
    diagnostic:certification==="uncertified"?r!.diagnostic:null,eliminations:r?.eliminations??[],hands:r?.hands??0,reasons:r?.reasons??[],
    classification:"tournament-result-not-model-strength-ranking",simulated:true,rankings:null};
}
