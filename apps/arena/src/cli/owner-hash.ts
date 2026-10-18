import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { hashPassphrase } from "../server/players";

/*
 * `pnpm owner:hash`: prompts for the owner passphrase (not echoed) and prints
 * the scrypt hash for ARENA_OWNER_PASSPHRASE_HASH. The passphrase itself is
 * never stored or printed. Use at least 16 characters (a long phrase is best).
 */
const muted = new Writable({ write: (_c, _e, cb) => cb() });
const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
process.stdout.write("Owner passphrase (not shown): ");
rl.question("", (answer) => {
  rl.close();
  process.stdout.write("\n");
  if (answer.length < 16) {
    console.error("Use at least 16 characters.");
    process.exit(1);
  }
  console.log(hashPassphrase(answer));
});
