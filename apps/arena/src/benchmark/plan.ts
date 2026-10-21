import { createHmac } from "node:crypto";
import { canonical, digest, ExperimentConfigSchema, type ExperimentConfig } from "@arena/ai";
import { seedCommitment } from "@arena/engine-adapter";
export { canonical, digest, ExperimentConfigSchema, type ExperimentConfig };

export interface TrialPlan { index: number; block: number; rotation: number; tableId: string; handId: string; seats: string[]; commitment: string; match?:number; hand?:number; button?:number }
export interface MatchPlan { index:number; pair:number; game:number; agents:[string,string,...string[]]; trials:number[]; initialButton?:number }
export interface ExperimentManifest { version: 1; id: string; config: ExperimentConfig; masterCommitment: string; design: "reset-stacks-cyclic-six-v1" | "reset-stacks-paired-heads-up-v1" | "heads-up-championship-v1" | "six-max-sit-and-go-v1"; schedule: TrialPlan[]; matches?:MatchPlan[] }

export function blockSeed(master: string, block: number, experimentContext: string): string {
  if (!/^[a-f0-9]{64}$/.test(master)) throw new Error("A private 256-bit master seed is required");
  return createHmac("sha256", Buffer.from(master, "hex")).update(`arena-benchmark-v1/${experimentContext}/block/${block}`).digest("hex");
}

/** No timestamps or generated IDs: the same config + private master yields the same plan. */
export function planExperiment(input: unknown, master: string): Readonly<ExperimentManifest> {
  blockSeed(master, 0, "validate");
  const config = ExperimentConfigSchema.parse(input);
  const masterCommitment = digest(["arena-benchmark-v1/master", master]);
  const hu=config.rules.variant==="heads-up-nlhe";
  const sitAndGo=config.championship?.format==="sit-and-go";
  const design = sitAndGo ? "six-max-sit-and-go-v1" : config.championship ? "heads-up-championship-v1" : hu ? "reset-stacks-paired-heads-up-v1" : "reset-stacks-cyclic-six-v1";
  const id = `exp-${digest({ version: 1, config, masterCommitment, design })}`;
  if(sitAndGo) {
    // Seats and the first button are committed to the private master; fixed for the whole tournament.
    const draw=(label:string,n:number)=>Number.parseInt(blockSeed(master,0,`${id}/${label}`).slice(0,12),16)%n;
    const seats=config.agents.map(a=>a.id);
    for(let i=seats.length-1;i>0;i--){const j=draw(`seat/${i}`,i+1);[seats[i],seats[j]]=[seats[j]!,seats[i]!];}
    const initialButton=draw("button",seats.length);
    const schedule:TrialPlan[]=Array.from({length:config.blocks},(_,index)=>{
      const tableId=`${id}/trial/${index}`,handId=`${tableId}/hand`;
      return {index,block:index,rotation:0,tableId,handId,seats:[...seats],commitment:seedCommitment(blockSeed(master,index,id),handId),match:0,hand:index};
    });
    return freeze({version:1,id,config,masterCommitment,design,schedule,matches:[{index:0,pair:0,game:0,agents:[seats[0]!,seats[1]!,...seats.slice(2)],trials:schedule.map(t=>t.index),initialButton}]});
  }
  if(config.championship) {
    const schedule:TrialPlan[]=[], matches:MatchPlan[]=[];
    const pairs:[string,string][]=[];
    for(let a=0;a<config.agents.length;a++)for(let b=a+1;b<config.agents.length;b++)pairs.push([config.agents[a]!.id,config.agents[b]!.id]);
    const elimination=config.championship.mode==="elimination", hands=config.blocks*(elimination?1:2);
    if(pairs.length*config.championship.bestOf*hands>60000)throw new Error("Championship schedule exceeds 60000 hands");
    for(let pair=0;pair<pairs.length;pair++)for(let game=0;game<config.championship.bestOf;game++) {
      const m:MatchPlan={index:matches.length,pair,game,agents:pairs[pair]!,trials:[]};
      const firstButton=Number.parseInt(blockSeed(master,pair,`${id}/button`).slice(0,2),16)%2;
      for(let hand=0;hand<hands;hand++) {
        const index=schedule.length, rotation=elimination?0:hand%2, block=elimination?index:(m.index*config.blocks+Math.floor(hand/2));
        const seats=elimination?[...m.agents]:[m.agents[(rotation+game)%2]!,m.agents[(rotation+game+1)%2]!];
        const tableId=`${id}/trial/${index}`,handId=`${tableId}/hand`;
        schedule.push({index,block,rotation,tableId,handId,seats,commitment:seedCommitment(blockSeed(master,block,id),handId),match:m.index,hand,button:elimination?(firstButton+game+hand)%2:0});m.trials.push(index);
      }
      matches.push(m);
    }
    if(schedule.length>60000)throw new Error("Championship schedule exceeds 60000 hands");
    return freeze({version:1,id,config,masterCommitment,design,schedule,matches});
  }
  const players=hu?2:6;
  const schedule = Array.from({ length: config.blocks * players }, (_, index) => {
    const block = Math.floor(index / players), rotation = index % players;
    const tableId = `${id}/trial/${index}`, handId = `${tableId}/hand`;
    return { index, block, rotation, tableId, handId, seats: config.agents.map((_, seat) => config.agents[(seat + rotation) % players]!.id), commitment: seedCommitment(blockSeed(master, block,id), handId) };
  });
  return freeze({ version: 1, id, config, masterCommitment, design, schedule });
}

export const rotationsPerBlock=(manifest:ExperimentManifest):number=>manifest.config.championship?.mode==="elimination"?1:manifest.config.rules.variant==="6-max-nlhe"?6:2;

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
