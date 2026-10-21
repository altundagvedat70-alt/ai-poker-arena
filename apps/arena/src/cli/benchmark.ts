import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connect, runMigrations } from "@arena/db";
import { ACTION_JSON_SCHEMA, ModelRegistry, PROMPT_VERSION, SYSTEM_PROMPT } from "@arena/ai";
import { digest, planExperiment } from "../benchmark/plan";
import { ExperimentStore } from "../benchmark/store";
import { runExperiment } from "../benchmark/runner";
import { experimentReport } from "../benchmark/statistics";
import { currentVersions } from "../benchmark/versions";

async function main(): Promise<void> {
  const [command, argument, count] = process.argv.slice(2);
  if (command === "example") {
    // `example hunter`: the Hunter baseline (a local policy, no provider) in seat 0, over 30 blocks.
    if (argument !== undefined && argument !== "hunter") throw new Error("Usage: benchmark example [hunter]");
    const registry = ModelRegistry.fromJson(JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../../config/models.json"), "utf8")));
    const agents: unknown[] = registry.defaultSeats().map((model,i) => ({ id: `agent-${i}`, kind: "llm", model, promptVersion: PROMPT_VERSION, promptDigest: digest([SYSTEM_PROMPT, ACTION_JSON_SCHEMA]) }));
    if (argument === "hunter") agents[0] = { id: "hunter", kind: "local", policy: { name: "hunter", version: "hunter-baseline-v1", parameters: { pushFoldBb: 12, betFraction: 0.6, style: "standard" } } };
    console.log(JSON.stringify({ name: argument === "hunter" ? "Local Hunter benchmark" : "Local reproducibility check", agents,
      versions: currentVersions(), rules: { variant: "6-max-nlhe", smallBlind: 50, bigBlind: 100, stack: 10000, timeoutMs: 30000, graceMs: 2000 }, blocks: argument === "hunter" ? 30 : 1,
      budget: { authorizationId: "REPLACE_WITH_LOCAL_AUTHORIZATION", accountId: "REPLACE_WITH_DISPOSABLE_ACCOUNT", capNano: 100000000, perDecisionNano: 20000000 },
      eligibility: { policy: "strict-v1", minBlocks: 30, minHandsPerAgent: 180, corrections: "exclude-block", failures: "exclude-block", humans: "forbidden" }, inference: "local-mock" }, null, 2));
    return;
  }
  if (!["migrate", "create", "step", "report", "reveal"].includes(command ?? "")) throw new Error("Usage: benchmark example [hunter] | migrate | create <config.json> | step <id> [maxTrials] | report <id> | reveal <id> <block>");
  // Deliberately never load .env or DATABASE_URL. No production/live entry point.
  const url = new URL(process.env.BENCHMARK_DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || !/^\/(arena_benchmark_|arena_test_)[a-zA-Z0-9_]+$/.test(url.pathname)) throw new Error("Use an explicitly named disposable local arena_benchmark_* database");
  const dbh = connect(url.toString());
  try {
    const store = new ExperimentStore(dbh.db);
    if (command === "migrate") { await runMigrations(dbh.db); console.log("Local benchmark schema migrated; no account was initialized."); return; }
    if (!argument) throw new Error("Missing argument");
    if (command === "create") {
      const master = process.env.BENCHMARK_MASTER_SEED ?? "", key = process.env.BENCHMARK_SEED_KEY ?? "";
      const manifest = planExperiment(JSON.parse(readFileSync(argument, "utf8")), master);
      await store.create(manifest, master, key); console.log(manifest.id);
    } else if (command === "step") {
      await runExperiment(dbh.db, argument, { seedKey: process.env.BENCHMARK_SEED_KEY ?? "", ...(count !== undefined ? { maxTrials: Number(count) } : {}) });
      console.log(JSON.stringify(await experimentReport(dbh.db, argument), null, 2));
    } else if (command === "report") console.log(JSON.stringify(await experimentReport(dbh.db, argument), null, 2));
    else console.log(JSON.stringify(await store.revealBlock(argument, Number(count), process.env.BENCHMARK_SEED_KEY ?? ""), null, 2));
  } finally { await dbh.close(); }
}
main().catch(() => { console.error("Benchmark command refused or failed. Check the explicit local database, arguments, seed key, manifest version and accounting authorization. No secret error details are printed."); process.exitCode = 1; });
