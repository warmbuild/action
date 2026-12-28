import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { append, input, isPullRequest, workspaceInput } from "./workflow-commands.mjs";

const PLAN_TIMEOUT_MS = 60_000;

const planArguments = (planFile, previous) => [
  "typecheck",
  "plan",
  "--repo",
  workspaceInput(),
  "--out",
  planFile,
  "--threshold",
  input("typecheck-threshold") || "100",
  "--warn",
  input("typecheck-warn") || "1000",
  "--max-files",
  input("typecheck-max-files") || "60",
  ...(previous ? ["--previous-xcconfig", previous] : []),
];

export function typecheckLines({ client, home, env, previous }) {
  if (!isPullRequest() || input("typecheck") === "false") return [];
  try {
    const planFile = join(home, "typecheck.json");
    const r = spawnSync(process.execPath, [client, ...planArguments(planFile, previous)], {
      encoding: "utf8",
      env,
      timeout: PLAN_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.stderr?.trim()) console.log(r.stderr.trim());
    if (r.status !== 0) return [];
    append("GITHUB_ENV", `WARMBUILD_TYPECHECK=${planFile}`);
    return r.stdout.split("\n").filter((l) => l.trim());
  } catch (e) {
    console.log(`Warmbuild: type-check timing off (${e?.message ?? e})`);
    return [];
  }
}
