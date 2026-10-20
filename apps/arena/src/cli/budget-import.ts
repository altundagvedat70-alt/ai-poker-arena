import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connect, runMigrations } from "@arena/db";
import { PostgresBudget } from "../accounting/PostgresBudget";

// Deliberately no .env loading, no implicit account creation, no edits to the source ledger.
// The operator explicitly supplies both the destination and the immutable source.
const args = process.argv.slice(2);
const source = args[args.indexOf("--ledger") + 1];
if (!args.includes("--confirm-import") || !args.includes("--ledger") || !source || !process.env.BUDGET_IMPORT_DATABASE_URL) {
  throw new Error("Explicit import requires BUDGET_IMPORT_DATABASE_URL, --ledger <file>, and --confirm-import. Stop all old file-ledger writers first.");
}
const ledger = JSON.parse(readFileSync(resolve(source), "utf8"));
const db = connect(process.env.BUDGET_IMPORT_DATABASE_URL);
try {
  await runMigrations(db.db);
  await PostgresBudget.importLedger(db.db, ledger);
  const s = await PostgresBudget.accountSnapshot(db.db);
  console.log(JSON.stringify({ totalUsd: s.totalUsd, spentUsd: s.spentUsd, heldUsd: s.heldUsd, remainingUsd: s.remainingUsd, requests: s.requests }));
} finally { await db.close(); }
