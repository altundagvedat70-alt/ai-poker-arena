import { connect, runMigrations } from "./client";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}
const handle = connect(url);
await runMigrations(handle.db);
await handle.close();
console.log("Migrations applied");
