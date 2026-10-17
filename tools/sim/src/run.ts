/**
 * Headless simulator with the leak canary.
 *
 *   pnpm sim --hands 10000 --seed 1 --humans 3 --holecam
 */
import { runSimulation } from "./simulate";

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
};

const started = Date.now();
const report = runSimulation({
  hands: arg("hands", 10_000),
  seed: arg("seed", 1),
  humans: arg("humans", 3),
  holeCamAllowed: process.argv.includes("--holecam"),
});
const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(
  `${report.hands} hands (${report.humanHands} with humans, ${report.simulatedHours.toFixed(1)} h of table time) in ${secs} s`,
);
console.log(`payloads checked: ${report.payloadsChecked}; leaks: ${report.leaks.length}; integrity violations: ${report.integrityViolations}`);
console.log(`timeouts: ${report.timeouts}; digest: ${report.digest}`);
for (const leak of report.leaks.slice(0, 5)) console.log(`LEAK ${leak}`);
process.exit(report.leaks.length === 0 && report.integrityViolations === 0 ? 0 : 1);
