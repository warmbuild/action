import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const client = join(here, "client", "warmbuild.mjs");
const temp = process.env.RUNNER_TEMP ?? "/tmp";
const home = join(temp, "warmbuild");
const paths = {
  // Unix socket paths are limited to about 100 bytes.
  socket: home.length < 80 ? join(home, "warmbuild.sock") : `/tmp/warmbuild-${process.pid}.sock`,
  dir: join(home, "store"),
  cas: join(home, "cas"),
  pid: join(home, "warmbuild.pid"),
  log: join(home, "warmbuild.log"),
  stats: join(home, "stats.json"),
  xcconfig: join(home, "warmbuild.xcconfig"),
};

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
const append = (file, line) => {
  try {
    // One line per entry: a newline in a value (a test name from a pull request) would start
    // another output or environment variable.
    appendFileSync(process.env[file], `${String(line).replace(/[\r\n]+/g, " ")}\n`);
  } catch {}
};
const output = (name, value) => append("GITHUB_OUTPUT", `${name}=${value}`);
const state = (name, value) => append("GITHUB_STATE", `${name}=${value}`);

// Any failure here leaves the build as it was: no settings, a warning, exit 0.
const disable = (why) => {
  console.log(`::warning title=Warmbuild::${why}; building without the cache`);
  output("enabled", "false");
  process.exit(0);
};
process.on("uncaughtException", (e) => disable(`setup failed: ${e?.message ?? e}`));

mkdirSync(home, { recursive: true });
state("started", String(Date.now()));
state("url", input("url"));
state("workspace", input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd());
state("packages", input("packages") || "true");
state("report", input("report") || "true");
state("report-budget", input("report-budget") || "90");

// Test selection, on pull requests only: the default branch runs everything and catches what a
// pull request skipped. Any failure here runs every test.
function selectTests() {
  if (input("select-tests") !== "true") return;
  try {
    trySelectTests();
  } catch (e) {
    console.log(
      `::warning title=Warmbuild::test selection failed (${e?.message ?? e}); every test runs`,
    );
    output("tests", "all");
  }
}

function trySelectTests() {
  const pullRequest = (process.env.GITHUB_EVENT_NAME ?? "").startsWith("pull_request");
  const everything = (why) => {
    console.log(`Warmbuild: every test runs (${why})`);
    output("tests", "all");
    output("only-testing", "");
    output("swift-filter", "");
    append("GITHUB_ENV", "WARMBUILD_ONLY_TESTING=");
  };
  if (!pullRequest) return everything("not a pull request");
  const lines = (name) =>
    input(name)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  const selectionFile = join(home, "selection.json");
  const r = spawnSync(
    process.execPath,
    [
      client,
      "tests",
      "--repo",
      input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd(),
      "--format",
      "json",
      "--out",
      selectionFile,
      ...(input("url") ? ["--url", input("url")] : []),
      "--sample",
      input("select-tests-sample") || "0.05",
      // `--flag=value`: a value that starts with "-" would be read as another flag.
      ...lines("select-tests-ignore").map((pattern) => `--ignore=${pattern}`),
      ...lines("select-tests-always").map((id) => `--always=${id}`),
      ...(input("select-tests-scheme") ? ["--scheme", input("select-tests-scheme")] : []),
      ...(process.env.GITHUB_STEP_SUMMARY ? ["--summary", process.env.GITHUB_STEP_SUMMARY] : []),
    ],
    { encoding: "utf8", env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.stderr?.trim()) console.log(r.stderr.trim());
  let s;
  try {
    s = JSON.parse(r.stdout);
  } catch {
    return everything(`selection failed${r.status ? ` (exit ${r.status})` : ""}`);
  }
  append("GITHUB_ENV", `WARMBUILD_SELECTION=${selectionFile}`);
  if (s.all) return everything(s.reason);
  const args = s.xcodebuild.join(" ");
  output("tests", s.xcodebuildTests ?? (s.ids.length ? "some" : "none"));
  output("only-testing", args);
  output("swift-filter", s.swiftFilter ?? "");
  append("GITHUB_ENV", `WARMBUILD_ONLY_TESTING=${args}`);
}

const token = input("token");
if (token) console.log(`::add-mask::${token}`);

// GitHub gives a pull request from a fork no OIDC token and no secrets, so there is nothing to
// sign in with. Said once, as a notice (nothing is wrong), instead of a failed request per lookup.
function isForkPullRequest() {
  if (!(process.env.GITHUB_EVENT_NAME ?? "").startsWith("pull_request")) return false;
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    return event.pull_request?.head?.repo?.full_name !== event.pull_request?.base?.repo?.full_name;
  } catch {
    return false;
  }
}

function skipWithoutCredentials() {
  if (token || process.env.ACTIONS_ID_TOKEN_REQUEST_URL) return;
  if (isForkPullRequest()) {
    const why =
      "fork pull request: GitHub gives it no OIDC token, so this build runs without the cache";
    console.log(`::notice title=Warmbuild::${why}`);
    const summary = `### Warmbuild\n\nNot used: ${why}. Pushes to the default branch fill the cache.\n`;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY ?? "/dev/null", summary);
    output("enabled", "false");
    output("tests", "all");
    process.exit(0);
  }
  disable(
    "the job has no OIDC token: add `permissions: id-token: write` to the job (or the workflow), or pass a `token` input",
  );
}
skipWithoutCredentials();

// A checkout below the workspace (actions/checkout `path:`) needs the `workspace` input: without
// it the Swift package pins and the CI report look in the wrong folder and find nothing.
function warnAboutMisplacedWorkspace() {
  const workspace = input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd();
  if (existsSync(join(workspace, ".git"))) return;
  const why = `no git checkout at ${workspace}; if actions/checkout used \`path:\`, set the Action's \`workspace:\` input to that folder, or the Swift package cache and the CI report find nothing`;
  console.log(`::warning title=Warmbuild::${why}`);
}
warnAboutMisplacedWorkspace();
const env = {
  ...process.env,
  ...(token ? { WARMBUILD_TOKEN: token } : {}),
  ...(input("build") ? { WARMBUILD_BUILD: input("build") } : {}),
};
const common = ["--socket", paths.socket];
selectTests();

const out = openSync(paths.log, "a");
const start = spawnSync(
  process.execPath,
  [
    client,
    "start",
    ...common,
    "--dir",
    paths.dir,
    "--url",
    input("url"),
    "--stats",
    paths.stats,
    "--pid",
    paths.pid,
    "--log",
    paths.log,
  ],
  { env, stdio: ["ignore", out, out], timeout: 60_000 },
);
closeSync(out);
state("pid", paths.pid);
state("stats", paths.stats);
state("log", paths.log);
if (start.status !== 0) {
  spawnSync(process.execPath, [client, "stop", "--pid", paths.pid], {
    stdio: "ignore",
    timeout: 30_000,
  });
  disable(`the cache server did not start (see ${paths.log})`);
}

const flags = spawnSync(
  process.execPath,
  [
    client,
    "flags",
    ...common,
    "--cas-path",
    paths.cas,
    "--workspace",
    input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd(),
    "--link",
  ],
  {
    encoding: "utf8",
  },
);
if (flags.status !== 0) disable("could not compute the xcodebuild settings");
if (flags.stderr.trim()) console.log(`::warning title=Warmbuild::${flags.stderr.trim()}`);

const previous = process.env.XCODE_XCCONFIG_FILE;

// Pull requests only: the compiler's type-check timers in the targets the pull request changes
// (`warmbuild typecheck plan` says why only there). Any failure leaves the settings as they were.
function typecheckLines() {
  if (
    !(process.env.GITHUB_EVENT_NAME ?? "").startsWith("pull_request") ||
    input("typecheck") === "false"
  )
    return [];
  try {
    const planFile = join(home, "typecheck.json");
    const r = spawnSync(
      process.execPath,
      [
        client,
        "typecheck",
        "plan",
        "--repo",
        input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd(),
        "--out",
        planFile,
        "--threshold",
        input("typecheck-threshold") || "100",
        "--warn",
        input("typecheck-warn") || "1000",
        "--max-files",
        input("typecheck-max-files") || "60",
        ...(previous ? ["--previous-xcconfig", previous] : []),
      ],
      { encoding: "utf8", env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    if (r.stderr?.trim()) console.log(r.stderr.trim());
    if (r.status !== 0) return [];
    append("GITHUB_ENV", `WARMBUILD_TYPECHECK=${planFile}`);
    return r.stdout.split("\n").filter((l) => l.trim());
  } catch (e) {
    console.log(`Warmbuild: type-check timing off (${e?.message ?? e})`);
    return [];
  }
}
const lines = flags.stdout
  .split("\n")
  .filter(Boolean)
  .map((setting) => {
    const at = setting.indexOf("=");
    return `${setting.slice(0, at)} = ${setting.slice(at + 1)}`;
  });
writeFileSync(
  paths.xcconfig,
  [...(previous ? [`#include "${previous}"`] : []), ...lines, ...typecheckLines(), ""].join("\n"),
);

// SourcePackages, before xcodebuild resolves them. A restore that takes this long would cost
// more than resolving does.
if (input("packages") !== "false") {
  const workspace = input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd();
  const restore = ["packages", "restore", "--url", input("url"), "--workspace", workspace];
  spawnSync(process.execPath, [client, ...restore], { env, stdio: "inherit", timeout: 90_000 });
}

append("GITHUB_ENV", `XCODE_XCCONFIG_FILE=${paths.xcconfig}`);
output("enabled", "true");
output("xcconfig", paths.xcconfig);
output("stats", paths.stats);
console.log(
  `Warmbuild: cache server on ${paths.socket}; xcodebuild picks it up through XCODE_XCCONFIG_FILE`,
);
