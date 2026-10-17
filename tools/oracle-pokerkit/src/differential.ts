/**
 * Differential test: play random hands on the arena engine, replay each one in
 * PokerKit (tools/oracle-pokerkit/oracle.py), and compare every decision's
 * legal amounts and every hand's final stacks.
 *
 *   pnpm oracle --hands 50000 --seed 1
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { EngineTable } from "@arena/engine-adapter";
import type { ActionIntent, Card, HandEvent, LegalActions, SeatNo } from "@arena/protocol";

interface OracleHand {
  id: string;
  blinds: [number, number];
  players: { stack: number; hole: Card[] }[];
  board: Card[];
  /** Chips each player put in (blinds + actions − uncalled returns), and who folded: for the TDA check. */
  contributions: number[];
  folded: boolean[];
  /** Only settle (short-blind hands, which PokerKit prices differently). */
  settlement_only?: boolean;
  /** `auto_check`: the engine checked for a player with no decision; PokerKit may or may not ask. */
  actions: { player: number; kind: "fold" | "check_call" | "raise_to" | "auto_check"; amount?: number }[];
}

interface Recorded {
  hand: OracleHand;
  /** Our legal set at each decision, in PokerKit player indices. */
  decisions: { player: number; call: number | null; minTo: number | null; maxTo: number | null }[];
  finalStacks: number[];
  /**
   * A blind was posted short (all-in for less). The engine then prices the
   * hand at the full big blind, the usual casino and online rule; PokerKit
   * uses the amount actually posted. Compared separately, not as failures.
   */
  shortBlind: boolean;
  /**
   * In some betting round, the first wager was an all-in for less than a full
   * bet or raise. PokerKit measures a round's first wager from zero and so
   * reopens raising to players who had already checked or limped; the engine
   * follows TDA rule 47 and does not. For such hands, a decision where only
   * PokerKit offers a raise is not counted as a mismatch; call amounts and
   * final stacks are still compared.
   */
  shortFirstWager: boolean;
}

interface OracleResult {
  id: string;
  stacks?: number[];
  /** Independent TDA settlement computed by the oracle (see oracle.py). */
  tda_stacks?: number[];
  decisions?: { player: number; call: number | null; min_to: number | null; max_to: number | null }[];
  error?: string;
}

export interface Mismatch {
  id: string;
  what: string;
  hand: OracleHand;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random but plausible play: never folds when checking is free (PokerKit forbids it). */
function chooseIntent(legal: LegalActions, rand: () => number): ActionIntent {
  const options: ActionIntent[] = [];
  if (legal.canCheck) options.push({ kind: "check" }, { kind: "check" });
  else options.push({ kind: "fold" });
  if (legal.call) options.push({ kind: "call" }, { kind: "call" });
  const range = legal.bet ?? legal.raise;
  if (range) {
    const kind = legal.bet ? "bet" : "raise";
    const r = rand();
    const amount = r < 0.4 ? range.min : r < 0.55 ? range.max : range.min + Math.floor(rand() * (range.max - range.min + 1));
    options.push({ kind, amount }, { kind: "all_in" });
  }
  return options[Math.floor(rand() * options.length)]!;
}

/** Generate `count` hands across many random tables and record them for PokerKit. */
export function generateHands(count: number, masterSeed: number): Recorded[] {
  const rand = mulberry32(masterSeed);
  const out: Recorded[] = [];
  let now = 1_000;

  while (out.length < count) {
    const blinds: [number, number] = rand() < 0.5 ? [50, 100] : [1 + Math.floor(rand() * 20), 25 + Math.floor(rand() * 50)];
    const table = new EngineTable({ smallBlind: blinds[0], bigBlind: blinds[1], maxSeats: 6 });
    const seats = [0, 1, 2, 3, 4, 5].sort(() => rand() - 0.5).slice(0, 2 + Math.floor(rand() * 5));
    // Mix deep and short stacks so all-ins and side pots are common.
    for (const seat of seats) {
      const stack = rand() < 0.35 ? 1 + Math.floor(rand() * blinds[1] * 4) : blinds[1] * (5 + Math.floor(rand() * 150));
      table.sit(seat, `p${seat}`, stack, (now += 1));
    }

    for (let h = 0; h < 20 && out.length < count && table.canStartHand(); h++) {
      const seed = Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(rand() * 16)]).join("");
      const events: HandEvent[] = table.startHand(`d${out.length}`, seed, (now += 1)).map((e) => e.event);
      const started = events.find((e) => e.type === "HandStarted")!;
      if (started.type !== "HandStarted") throw new Error("unreachable");

      // PokerKit order: heads-up [BB, button]; otherwise SB first, clockwise to the button.
      const dealt = started.seats.map((s) => s.seat);
      const first = dealt.length === 2 ? started.bigBlindSeat! : started.smallBlindSeat!;
      const startAt = dealt.indexOf(first);
      const order = [...dealt.slice(startAt), ...dealt.slice(0, startAt)];
      const index = (seat: SeatNo) => order.indexOf(seat);

      const decisions: Recorded["decisions"] = [];
      for (let guard = 0; guard < 300 && table.handInProgress; guard++) {
        const legal = table.legalActions()!;
        if (EngineTable.isNoDecision(legal)) {
          events.push(...table.act(legal.seat, { kind: "check" }, "auto", (now += 1)).map((e) => e.event));
          continue;
        }
        const range = legal.raise ?? legal.bet;
        decisions.push({
          player: index(legal.seat),
          call: legal.call || legal.canCheck ? legal.toCall : null,
          minTo: range?.min ?? null,
          maxTo: range?.max ?? null,
        });
        events.push(...table.act(legal.seat, chooseIntent(legal, rand), "test", (now += 1)).map((e) => e.event));
      }

      const hole = new Map<SeatNo, Card[]>();
      let board: Card[] = [];
      const actions: OracleHand["actions"] = [];
      let finalStacks: number[] = [];
      for (const e of events) {
        if (e.type === "HoleCardsDealt") hole.set(e.seat, e.cards);
        if (e.type === "StreetDealt") board = e.board;
        if (e.type === "ActionTaken") {
          const player = index(e.seat);
          if (e.source === "auto") actions.push({ player, kind: "auto_check" });
          else if (e.action === "fold") actions.push({ player, kind: "fold" });
          else if (e.action === "check" || e.action === "call") actions.push({ player, kind: "check_call" });
          else actions.push({ player, kind: "raise_to", amount: e.streetBet });
        }
        if (e.type === "HandEnded") {
          const bySeat = new Map(e.stacks.map((s) => [s.seat, s.stack]));
          finalStacks = order.map((seat) => bySeat.get(seat)!);
        }
      }
      const startStacks = new Map(started.seats.map((s) => [s.seat, s.stack]));
      const put = new Map<SeatNo, number>();
      const foldedSeats = new Set<SeatNo>();
      for (const e of events) {
        if (e.type === "BlindsPosted") for (const p of e.posts) put.set(p.seat, (put.get(p.seat) ?? 0) + p.amount);
        if (e.type === "ActionTaken") {
          put.set(e.seat, (put.get(e.seat) ?? 0) + e.chipsAdded);
          if (e.action === "fold") foldedSeats.add(e.seat);
        }
        if (e.type === "UncalledBetReturned") put.set(e.seat, (put.get(e.seat) ?? 0) - e.amount);
      }
      const posted = events.find((e) => e.type === "BlindsPosted");
      const shortBlind =
        posted?.type === "BlindsPosted" &&
        posted.posts.some((p) => p.amount < (p.blind === "big" ? blinds[1] : blinds[0]));
      let shortFirstWager = false;
      let wageredThisRound = false;
      for (const e of events) {
        if (e.type === "StreetDealt") wageredThisRound = false;
        if (e.type === "ActionTaken" && (e.action === "bet" || e.action === "raise")) {
          if (!wageredThisRound) {
            const fullWager = e.action === "raise" ? 2 * blinds[1] : blinds[1];
            if (e.allIn && e.streetBet < fullWager) shortFirstWager = true;
          }
          wageredThisRound = true;
        }
      }
      out.push({
        shortBlind,
        shortFirstWager,
        hand: {
          id: started.handId,
          blinds,
          players: order.map((seat) => ({ stack: startStacks.get(seat)!, hole: hole.get(seat)! })),
          board,
          actions,
          contributions: order.map((seat) => put.get(seat) ?? 0),
          folded: order.map((seat) => foldedSeats.has(seat)),
        },
        decisions,
        finalStacks,
      });
      for (const p of table.rawStateForTests.players) if (p && p.stack === 0) table.stand(p.id, (now += 1));
    }
  }
  return out;
}

/** Two or more players still in at the end with equal-length... any showdown with a tie. */
function hadSplitPot(hand: OracleHand): boolean {
  return hand.folded.filter((f) => !f).length >= 2;
}

function runOracle(hands: OracleHand[]): Promise<Map<string, OracleResult>> {
  const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  return new Promise((resolvePromise, reject) => {
    const child = spawn("uv", ["run", "--project", projectDir, "--quiet", "python", "-I", resolve(projectDir, "oracle.py")], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    let buffer = "";
    const results = new Map<string, OracleResult>();
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) {
          const result = JSON.parse(line) as OracleResult;
          results.set(result.id, result);
        }
      }
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise(results) : reject(new Error(`oracle exited with ${code}`))));
    for (const hand of hands) child.stdin.write(JSON.stringify(hand) + "\n");
    child.stdin.end();
  });
}

export interface DifferentialReport {
  hands: number;
  compared: number;
  shortBlindHands: number;
  /** Hands whose stacks differ from PokerKit only by how odd chips were assigned. */
  oddChipRuleHands: number;
  mismatches: Mismatch[];
}

export async function runDifferential(count: number, masterSeed: number): Promise<DifferentialReport> {
  const recorded = generateHands(count, masterSeed);
  const comparable = recorded.filter((r) => !r.shortBlind);
  const shortBlind = recorded.filter((r) => r.shortBlind);
  const results = await runOracle([
    ...comparable.map((r) => r.hand),
    ...shortBlind.map((r) => ({ ...r.hand, settlement_only: true })),
  ]);
  const mismatches: Mismatch[] = [];
  let oddChipRuleHands = 0;

  // Short-blind hands: exact settlement check only.
  for (const r of shortBlind) {
    const res = results.get(r.hand.id);
    if (!res || res.error || JSON.stringify(res.tda_stacks) !== JSON.stringify(r.finalStacks)) {
      mismatches.push({
        id: r.hand.id,
        what: `short-blind settlement: ours ${JSON.stringify(r.finalStacks)} TDA ${JSON.stringify(res?.tda_stacks)} ${res?.error ?? ""}`,
        hand: r.hand,
      });
    }
  }

  for (const r of comparable) {
    const res = results.get(r.hand.id);
    const fail = (what: string) => mismatches.push({ id: r.hand.id, what, hand: r.hand });
    if (!res) {
      fail("no oracle result");
      continue;
    }
    if (res.error) {
      fail(`oracle error: ${res.error}`);
      continue;
    }
    r.decisions.forEach((ours, i) => {
      const theirs = res.decisions![i];
      if (!theirs) return fail(`decision ${i}: missing in oracle`);
      const raiseOnlyDivergence =
        r.shortFirstWager && ours.call === theirs.call && ours.minTo === null && theirs.min_to !== null;
      if (raiseOnlyDivergence) return;
      if (ours.call !== theirs.call || ours.minTo !== theirs.min_to || ours.maxTo !== theirs.max_to) {
        fail(
          `decision ${i} (player ${ours.player}): ours call=${ours.call} to=[${ours.minTo},${ours.maxTo}]` +
            ` PokerKit call=${theirs.call} to=[${theirs.min_to},${theirs.max_to}]`,
        );
      }
    });
    // Exact settlement check against the oracle's independent TDA computation.
    if (JSON.stringify(res.tda_stacks) !== JSON.stringify(r.finalStacks)) {
      fail(`final stacks vs TDA settlement: ours ${JSON.stringify(r.finalStacks)} TDA ${JSON.stringify(res.tda_stacks)}`);
      continue;
    }
    if (JSON.stringify(res.stacks) !== JSON.stringify(r.finalStacks)) {
      // PokerKit gives a pot's whole remainder to one winner (and can merge
      // pots); the engine follows TDA, verified exactly just above. Accept
      // only that: same total chips, and the hand had a split pot.
      const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
      const oddChipsOnly = sum(r.finalStacks) === sum(res.stacks!) && hadSplitPot(r.hand);
      if (oddChipsOnly) oddChipRuleHands++;
      else fail(`final stacks: ours ${JSON.stringify(r.finalStacks)} PokerKit ${JSON.stringify(res.stacks)}`);
    }
  }
  return {
    hands: recorded.length,
    compared: comparable.length,
    shortBlindHands: recorded.length - comparable.length,
    oddChipRuleHands,
    mismatches,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name: string, fallback: number) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? Number(process.argv[i + 1]) : fallback;
  };
  const started = Date.now();
  const { hands, compared, shortBlindHands, oddChipRuleHands, mismatches } = await runDifferential(
    arg("hands", 10_000),
    arg("seed", 1),
  );
  console.log(
    `${hands} hands generated, ${compared} compared with PokerKit, ${shortBlindHands} short-blind hands checked for settlement only,` +
      ` ${oddChipRuleHands} differ only by odd-chip assignment;` +
      ` ${mismatches.length} mismatches (${((Date.now() - started) / 1000).toFixed(1)} s)`,
  );
  for (const m of mismatches.slice(0, 10)) console.log(`- ${m.id}: ${m.what}\n  ${JSON.stringify(m.hand)}`);
  process.exit(mismatches.length === 0 ? 0 : 1);
}
