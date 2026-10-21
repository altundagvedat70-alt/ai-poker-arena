import { connect } from "@arena/db";
import { runExperiment } from "../../src/benchmark/runner";
const h=connect(process.env.PHASE2_DB!);
await runExperiment(h.db,process.env.PHASE2_ID!,{seedKey:process.env.PHASE2_KEY!,maxTrials:1,mock:{behavior:() => {process.send?.({dispatched:true});return {kind:"slow",delayMs:60000,then:{kind:"legal"}};}}});
await h.close();
