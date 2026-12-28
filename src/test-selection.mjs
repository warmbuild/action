import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { append, input, isPullRequest, output, workspaceInput } from "./workflow-commands.mjs";

const SELECTION_TIMEOUT_MS = 120_000;

const inputLines = (name) =>
  input(name)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

const runEverything = (why) => {
  console.log(`Warmbuild: every test runs (${why})`);
  output("tests", "all");
  output("only-testing", "");
  output("swift-filter", "");
  append("GITHUB_ENV", "WARMBUILD_ONLY_TESTING=");
};

const selectionArguments = (selectionFile) => [
  "tests",
  "--repo",
  workspaceInput(),
  "--format",
  "json",
  "--out",
  selectionFile,
  ...(input("url") ? ["--url", input("url")] : []),
  "--sample",
  input("select-tests-sample") || "0.05",
  ...(input("select-tests-incremental") === "true" ? ["--incremental"] : []),
  // `--flag=value`: a value that starts with "-" would be read as another flag.
  ...inputLines("select-tests-ignore").map((pattern) => `--ignore=${pattern}`),
  ...inputLines("select-tests-always").map((id) => `--always=${id}`),
  ...(input("select-tests-scheme") ? ["--scheme", input("select-tests-scheme")] : []),
  ...(process.env.GITHUB_STEP_SUMMARY ? ["--summary", process.env.GITHUB_STEP_SUMMARY] : []),
];

function trySelectTests({ client, home, env }) {
  if (!isPullRequest()) return runEverything("not a pull request");
  const selectionFile = join(home, "selection.json");
  const r = spawnSync(process.execPath, [client, ...selectionArguments(selectionFile)], {
    encoding: "utf8",
    env,
    timeout: SELECTION_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.stderr?.trim()) console.log(r.stderr.trim());
  let s;
  try {
    s = JSON.parse(r.stdout);
  } catch {
    return runEverything(`selection failed${r.status ? ` (exit ${r.status})` : ""}`);
  }
  append("GITHUB_ENV", `WARMBUILD_SELECTION=${selectionFile}`);
  if (s.all) return runEverything(s.reason);
  const args = s.xcodebuild.join(" ");
  output("tests", s.xcodebuildTests ?? (s.ids.length ? "some" : "none"));
  output("only-testing", args);
  output("swift-filter", s.swiftFilter ?? "");
  append("GITHUB_ENV", `WARMBUILD_ONLY_TESTING=${args}`);
}

export function selectTests(context) {
  if (input("select-tests") !== "true") return;
  try {
    trySelectTests(context);
  } catch (e) {
    console.log(
      `::warning title=Warmbuild::test selection failed (${e?.message ?? e}); every test runs`,
    );
    output("tests", "all");
  }
}
