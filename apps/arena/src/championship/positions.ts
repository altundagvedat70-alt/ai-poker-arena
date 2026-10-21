import type { BlindPlan } from "@arena/engine-adapter";

/** Positions of a completed hand, as recorded in its HandStarted event / hands row. */
export interface HandPositions { buttonSeat:number;smallBlindSeat:number|null;bigBlindSeat:number;dealt:number }

/**
 * Positions a continuous table would choose for the next hand, given the seats still holding chips.
 * Each tournament hand is a fresh single-hand table, so the rotation state is carried here instead.
 *
 * Three or more players: EngineTable.planBlinds, the moving big blind (GAME-STATE-DESIGN.md §3, R1–R3).
 * Two players: the engine's own heads-up rule (R5). Its button is the previous big blind when that
 * player survived; otherwise the engine falls back to its seat-index button, which after a 3+ handed
 * hand sits on the previous small blind and after a heads-up hand one seat past the previous button.
 *
 * tournament-positions.test.ts proves this against a continuous engine table. Never change one
 * without the other.
 */
export function nextPositions(maxSeats:number,alive:readonly number[],previous:HandPositions|null,initialButton:number):BlindPlan {
  const seats=[...alive].sort((a,b)=>a-b);
  if(seats.length<2 || new Set(seats).size!==seats.length || seats.some(s=>!Number.isInteger(s)||s<0||s>=maxSeats))throw new Error("Invalid surviving seats");
  const after=(seat:number)=>seats.find(s=>s>seat)??seats[0]!;
  const before=(seat:number)=>[...seats].reverse().find(s=>s<seat)??seats[seats.length-1]!;
  if(seats.length===2) {
    let button:number;
    if(!previous) {
      if(!seats.includes(initialButton))throw new Error("Initial button must be a seated entrant");
      button=initialButton;
    } else if(seats.includes(previous.bigBlindSeat))button=previous.bigBlindSeat;
    else {
      const moved=previous.dealt===2?(previous.buttonSeat+1)%maxSeats:previous.smallBlindSeat!;
      button=seats.includes(moved)?moved:after(moved);
    }
    return {buttonSeat:button,smallBlindSeat:button,bigBlindSeat:after(button)};
  }
  if(!previous) {
    if(!seats.includes(initialButton))throw new Error("Initial button must be a seated entrant");
    const smallBlindSeat=after(initialButton);
    return {buttonSeat:initialButton,smallBlindSeat,bigBlindSeat:after(smallBlindSeat)};
  }
  const bigBlindSeat=after(previous.bigBlindSeat),smallBlindSeat=before(bigBlindSeat);
  return {buttonSeat:before(smallBlindSeat),smallBlindSeat,bigBlindSeat};
}
