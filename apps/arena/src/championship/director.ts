import { eq,sql } from "drizzle-orm";
import { schema,type ArenaDb } from "@arena/db";
import { canonical,digest,blockSeed,type ExperimentManifest,type MatchPlan } from "../benchmark/plan";
import { ExperimentStore } from "../benchmark/store";
import { runTrial,type BenchmarkRunOptions } from "../benchmark/runner";
import { assertExperimentVersions } from "../benchmark/versions";
import { experimentReport } from "../benchmark/statistics";
import { PostgresBudget } from "../accounting/PostgresBudget";
import { recoverAfterRestart } from "../recording/recovery";
import { TableLease } from "../server/ownership";
import { championshipOutcome,matchProgress,seriesState,type MatchResult,type MatchState } from "./state";
import { tournamentOutcome,tournamentProgress,type TournamentResult } from "./tournament";

const isSitAndGo=(m:ExperimentManifest)=>m.config.championship?.format==="sit-and-go";
const outcomeOf=(m:ExperimentManifest,matches:MatchState[])=>isSitAndGo(m)?tournamentOutcome(m,matches):championshipOutcome(m,matches);

export async function championshipMatches(db:ArenaDb,id:string):Promise<MatchState[]> {
  const rows=await db.select().from(schema.championshipMatches).where(eq(schema.championshipMatches.experimentId,id));
  for(const r of rows)if(r.result && digest(r.result)!==r.resultHash)throw new Error("Championship result integrity failure");
  return rows.sort((a,b)=>a.matchNo-b.matchNo).map(r=>({index:r.matchNo,status:r.status,result:r.result as MatchResult|null}));
}
export async function championshipReport(db:ArenaDb,id:string) {
  const manifest=await new ExperimentStore(db).manifest(id);if(!manifest.matches)throw new Error("Not a championship experiment");
  const [row]=await db.select().from(schema.championships).where(eq(schema.championships.experimentId,id));
  if(row?.result && digest(row.result)!==row.resultHash)throw new Error("Championship result integrity failure");
  const matches=await championshipMatches(db,id);
  return {experimentId:id,persistedStatus:row?.status??"not-started",outcome:row?.result??outcomeOf(manifest,matches),matches,benchmark:await experimentReport(db,id)};
}

/** The director has no LLM client or poker rules. It dispatches one recorded application hand. */
export async function runChampionship(db:ArenaDb,id:string,options:Omit<BenchmarkRunOptions,"maxTrials"> & {maxHands?:number}):Promise<void> {
  const store=new ExperimentStore(db),{manifest,master}=await store.unlock(id,options.seedKey);
  if(!manifest.matches || !manifest.config.championship)throw new Error("Not a championship experiment");
  assertExperimentVersions(manifest.config.versions);
  if(options.maxHands!==undefined && (!Number.isInteger(options.maxHands)||options.maxHands<0))throw new Error("Invalid hand limit");
  const lease=new TableLease(db,`benchmark:${id}`);let stopped=options.signal?.aborted??false,played=0;
  const stop=()=>{stopped=true;};options.signal?.addEventListener("abort",stop);
  try {
    await lease.start({onAcquired:async()=>{
      await PostgresBudget.reconcileOrphans(db,lease);
      await recoverAfterRestart(db,"championship interrupted",{ownerKey:lease.key,includeUnkeyed:false,guard:tx=>lease.guard(tx)});
      await store.recover(id,lease);
    },onLost:stop});
    if(!lease.isOwner)throw new Error("Championship is already owned by another coordinator");
    await db.transaction(async tx=>{
      await lease.guard(tx);
      await tx.insert(schema.championships).values({experimentId:id}).onConflictDoNothing();
      await tx.insert(schema.championshipMatches).values(manifest.matches!.map(m=>({experimentId:id,matchNo:m.index}))).onConflictDoNothing();
    });
    while(!stopped) {
      await lease.assertOwner();
      const [root]=await db.select().from(schema.championships).where(eq(schema.championships.experimentId,id));
      if(root!.status!=="running")break;
      let matches=await championshipMatches(db,id);
      const outcome=outcomeOf(manifest,matches);
      if(outcome.status!=="running") {
        for(const m of manifest.matches) {
          const current=matches.find(x=>x.index===m.index)!;
          if(current.status==="pending")await retireMatch(db,store,manifest,m,lease,outcome.status==="invalid"?"championship-invalid":"series-decided");
        }
        matches=await championshipMatches(db,id);
        await db.transaction(async tx=>{
          await lease.guard(tx);
          await tx.execute(sql`SELECT experiment_id FROM championships WHERE experiment_id=${id} FOR UPDATE`);
          const final=outcomeOf(manifest,matches);
          await tx.execute(sql`UPDATE championships SET status=${final.status},result=${canonical(final)}::jsonb,result_hash=${digest(final)} WHERE experiment_id=${id} AND status='running'`);
        });
        break;
      }
      const current=matches.find(m=>m.status==="pending"||m.status==="running");if(!current)throw new Error("Championship schedule incomplete");
      const plan=manifest.matches[current.index]!;
      if(!isSitAndGo(manifest) && seriesState(manifest,matches,plan.pair).complete){await retireMatch(db,store,manifest,plan,lease,"series-decided");continue;}
      if(current.status==="pending")await db.transaction(async tx=>{await lease.guard(tx);await tx.execute(sql`UPDATE championship_matches SET status='running' WHERE experiment_id=${id} AND match_no=${current.index} AND status='pending'`);});
      const rows=await store.results(id),progress=isSitAndGo(manifest)?tournamentProgress(manifest,plan,rows):matchProgress(manifest,plan,rows);
      if(progress.result) {
        const unused=plan.trials.filter(i=>rows.find(r=>r.index===i)?.status==="pending");
        await store.retire(id,unused,progress.result.status==="complete"?"eliminated":isSitAndGo(manifest)?"invalid-tournament":"invalid-match",lease);
        await publishMatch(db,id,plan,progress.result,lease);continue;
      }
      if(played>=(options.maxHands??Infinity))break;
      const trial=await store.claim(id,lease,progress.next!);if(!trial)throw new Error("Planned hand already claimed");
      try {await runTrial(db,manifest,trial,blockSeed(master,trial.block,id),lease,options,()=>stopped,progress.boundary!);}
      catch {throw new Error("Championship stopped; recover under a new fence before continuing");}
      played++;
    }
  } finally {options.signal?.removeEventListener("abort",stop);await lease.release();}
}

async function retireMatch(db:ArenaDb,store:ExperimentStore,manifest:ExperimentManifest,match:MatchPlan,lease:TableLease,reason:string) {
  await store.retire(manifest.id,match.trials,reason,lease);
  const result:MatchResult={status:"not_needed",winner:null,hands:0,net:{},stacks:{},reasons:[reason]};
  await db.transaction(async tx=>{await lease.guard(tx);await tx.execute(sql`UPDATE championship_matches SET status='not_needed',result=${canonical(result)}::jsonb,result_hash=${digest(result)} WHERE experiment_id=${manifest.id} AND match_no=${match.index} AND status='pending'`);});
}

async function publishMatch(db:ArenaDb,id:string,match:MatchPlan,result:MatchResult|TournamentResult,lease:TableLease) {
  // An uncertified tournament was faithfully played and recorded, but strict-v1 rated none of its compromised hands.
  const strict=!("certification" in result) || result.certification==="certified";
  await db.transaction(async tx=>{
    await lease.guard(tx);
    const {rows}=await tx.execute<{status:string;result_hash:string}>(sql`SELECT status,result_hash FROM championship_matches WHERE experiment_id=${id} AND match_no=${match.index} FOR UPDATE`);
    if(rows[0]?.status!=="running") {if(rows[0]?.result_hash===digest(result))return;throw new Error("Conflicting championship result");}
    if(result.status==="complete") {
      const valid=await tx.execute<{n:number}>(sql`SELECT count(*)::int AS n FROM benchmark_trials b JOIN arena_tables a ON a.id=b.table_id JOIN hands h ON h.table_id=a.id JOIN budget_sessions s ON s.id=b.budget_session_id
        WHERE b.experiment_id=${id} AND b.trial_index IN (${sql.join(match.trials.map(i=>sql`${i}`),sql`,`)}) AND b.status='complete' AND (${!strict} OR b.result->>'rated'='true')
          AND a.recording_status='valid' AND h.status='complete' AND s.closed AND NOT EXISTS(SELECT 1 FROM budget_requests r WHERE r.session_id=s.id AND r.settled_nano IS NULL)`);
      if(valid.rows[0]!.n!==result.hands || !result.hands)throw new Error("No advancement from invalid recording/accounting");
    }
    await tx.execute(sql`UPDATE championship_matches SET status=${result.status},result=${canonical(result)}::jsonb,result_hash=${digest(result)} WHERE experiment_id=${id} AND match_no=${match.index}`);
  });
}
