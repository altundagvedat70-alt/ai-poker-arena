import {connect} from "@arena/db";
import {runChampionship} from "../../src/championship/director";
const h=connect(process.env.PHASE3_DB!);
await runChampionship(h.db,process.env.PHASE3_ID!,{seedKey:process.env.PHASE3_KEY!,maxHands:1,mock:{behavior:()=>{process.send?.({dispatched:true});return {kind:"slow",delayMs:60000,then:{kind:"legal"}};}}});
await h.close();
