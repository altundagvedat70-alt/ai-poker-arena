import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {connect} from "@arena/db";
import {ModelRegistry,promptSpec,ACTION_JSON_SCHEMA} from "@arena/ai";
import {digest} from "../benchmark/plan";
import {currentVersions} from "../benchmark/versions";
import {runChampionship,championshipReport} from "../championship/director";
import {auditDecisionSnapshots} from "../championship/audit";

async function main() {
  const [command,id,count]=process.argv.slice(2);
  if(command==="example" && (id==="sit-and-go"||id==="sit-and-go-context"||id==="sit-and-go-hunter")) {
    // sit-and-go-context: the same tournament with six-max-tournament-v2 (tournament context in every prompt).
    // sit-and-go-hunter: the context-aware tournament with the Hunter baseline (local policy) in seat 0.
    const prompt=promptSpec(id==="sit-and-go"?"six-max-tournament":"six-max-tournament-context");
    const registry=ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(import.meta.dirname,"../../../../config/models.json"),"utf8")));
    console.log(JSON.stringify({name:id==="sit-and-go-hunter"?"Local six-max sit-and-go with the Hunter":"Local six-max sit-and-go",agents:registry.defaultSeats().map((model,i)=>({id:`agent-${i}`,kind:"llm",model,promptVersion:prompt.version,promptDigest:digest([prompt.system,ACTION_JSON_SCHEMA])})).map((a,i)=>id==="sit-and-go-hunter"&&i===0?{id:"hunter",kind:"local",policy:{name:"hunter",version:"hunter-baseline-v1",parameters:{pushFoldBb:12,betFraction:0.6,style:"standard"}}}:a),
      // A six-max tournament makes about a thousand decisions; size the cap so one cannot run out mid-tournament.
      versions:currentVersions(),rules:{variant:"6-max-nlhe",smallBlind:25,bigBlind:50,stack:1500,timeoutMs:30000,graceMs:2000},blocks:400,
      budget:{authorizationId:"REPLACE_WITH_UNIQUE_LOCAL_AUTHORIZATION",accountId:"REPLACE_WITH_DISPOSABLE_ACCOUNT",capNano:1000000000,perDecisionNano:20000000},
      eligibility:{policy:"strict-v1",minBlocks:30,minHandsPerAgent:180,corrections:"exclude-block",failures:"exclude-block",humans:"forbidden"},inference:"local-mock",
      championship:{format:"sit-and-go",bestOf:1,mode:"elimination",levels:[{afterHands:0,smallBlind:25,bigBlind:50},{afterHands:15,smallBlind:50,bigBlind:100},{afterHands:30,smallBlind:100,bigBlind:200},{afterHands:45,smallBlind:200,bigBlind:400},{afterHands:60,smallBlind:400,bigBlind:800},{afterHands:80,smallBlind:1000,bigBlind:2000}]}
    },null,2));return;
  }
  if(command==="example") {
    if(id!==undefined&&!['cash','elimination'].includes(id))throw new Error("Choose cash, elimination, sit-and-go, sit-and-go-context or sit-and-go-hunter");
    const mode=id==="cash"?"cash":"elimination",prompt=promptSpec(mode==="cash"?"heads-up-cash":"heads-up-elimination");
    const registry=ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(import.meta.dirname,"../../../../config/models.json"),"utf8")));
    console.log(JSON.stringify({name:"Local heads-up championship",agents:registry.defaultSeats().slice(0,2).map((model,i)=>({id:`agent-${i}`,kind:"llm",model,promptVersion:prompt.version,promptDigest:digest([prompt.system,ACTION_JSON_SCHEMA])})),
      versions:currentVersions(),rules:{variant:"heads-up-nlhe",smallBlind:50,bigBlind:100,stack:10000,timeoutMs:30000,graceMs:2000},blocks:mode==="cash"?30:200,
      budget:{authorizationId:"REPLACE_WITH_UNIQUE_LOCAL_AUTHORIZATION",accountId:"REPLACE_WITH_DISPOSABLE_ACCOUNT",capNano:100000000,perDecisionNano:20000000},
      eligibility:{policy:"strict-v1",minBlocks:30,minHandsPerAgent:180,corrections:"exclude-block",failures:"exclude-block",humans:"forbidden"},inference:"local-mock",
      championship:{format:"best-of",bestOf:3,mode,levels:mode==="cash"?[{afterHands:0,smallBlind:50,bigBlind:100}]:[{afterHands:0,smallBlind:50,bigBlind:100},{afterHands:20,smallBlind:100,bigBlind:200},{afterHands:40,smallBlind:500,bigBlind:1000},{afterHands:80,smallBlind:10000,bigBlind:20000}]}
    },null,2));return;
  }
  if(!["step","report","audit"].includes(command??"")||!id)throw new Error("Usage: championship example [cash|elimination|sit-and-go|sit-and-go-context|sit-and-go-hunter] | step <experiment-id> [maxHands] | report <experiment-id> | audit <experiment-id>");
  // Same explicit disposable DB boundary as Phase 2. Never load .env or provider credentials.
  const url=new URL(process.env.BENCHMARK_DATABASE_URL??"");
  if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)||!/^\/(arena_benchmark_|arena_test_)[a-zA-Z0-9_]+$/.test(url.pathname))throw new Error("Use a disposable local benchmark database");
  const h=connect(url.toString());
  try {
    // audit: rebuild every recorded sit-and-go decision prompt from durable records and compare its stored hash.
    if(command==="audit"){console.log(JSON.stringify(await auditDecisionSnapshots(h.db,id),null,2));return;}
    if(command==="step")await runChampionship(h.db,id,{seedKey:process.env.BENCHMARK_SEED_KEY??"",...(count!==undefined?{maxHands:Number(count)}:{})});
    console.log(JSON.stringify(await championshipReport(h.db,id),null,2));
  }finally{await h.close();}
}
main().catch(()=>{console.error("Championship refused or stopped. Check local database, seed key, pinned version, budget and durable match status. Private driver error details are not printed.");process.exitCode=1;});
