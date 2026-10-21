import { readFileSync, readdirSync } from "node:fs";
import { resolve, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { ENGINE_ID } from "@arena/engine-adapter";
import { digest, type ExperimentConfig } from "./plan";

const root = resolve(import.meta.dirname, "../../../..");
function sourceTree(paths: string[]): string {
  const files: string[] = [];
  const visit = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const p = resolve(path, entry.name);
      if (entry.isDirectory()) visit(p); else if (/\.(ts|json)$/.test(p)) files.push(p);
    }
  };
  paths.forEach(p => visit(resolve(root, p)));
  return digest(files.sort().map(p => [relative(root, p), readFileSync(p, "utf8")]));
}
export function currentVersions(): ExperimentConfig["versions"] {
  return { engineId: ENGINE_ID, engineDigest: digest([sourceTree(["packages/engine-adapter/src", "packages/protocol/src"]), readFileSync(resolve(root,"packages/engine-adapter/package.json"),"utf8")]),
    applicationCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    applicationDigest: digest([sourceTree(["apps/arena/src", "packages/ai/src", "packages/projector/src", "packages/stats/src", "packages/db/src"]), readFileSync(resolve(root, "pnpm-lock.yaml"), "utf8")]), node: process.version };
}
export function assertExperimentVersions(expected: ExperimentConfig["versions"]): void {
  const actual = currentVersions();
  if (digest(expected) !== digest(actual)) throw new Error("Incompatible experiment engine/application/runtime version; execution refused");
}
