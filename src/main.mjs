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
import { selectTests } from "./test-selection.mjs";
import { typecheckLines } from "./typecheck-settings.mjs";
import {
  append,
  disable,
  input,
  isPullRequest,
  output,
  state,
  workspaceInput,
} from "./workflow-commands.mjs";

// Unix socket paths are limited to about 100 bytes.
const MAX_SOCKET_HOME_LENGTH = 80;
// A restore that takes this long would cost more than resolving the packages does.
const PACKAGE_RESTORE_TIMEOUT_MS = 90_000;

const here = import.meta.dirname;
const client = join(here, "..", "client", "warmbuild.mjs");
const temp = process.env.RUNNER_TEMP ?? "/tmp";
const home = join(temp, "warmbuild");
const paths = {
  socket:
    home.length < MAX_SOCKET_HOME_LENGTH
      ? join(home, "warmbuild.sock")
      : `/tmp/warmbuild-${process.pid}.sock`,
  dir: join(home, "store"),
  cas: join(home, "cas"),
  pid: join(home, "warmbuild.pid"),
  log: join(home, "warmbuild.log"),
  stats: join(home, "stats.json"),
  xcconfig: join(home, "warmbuild.xcconfig"),
};

process.on("uncaughtException", (e) => disable(`setup failed: ${e?.message ?? e}`));

mkdirSync(home, { recursive: true });
state("started", String(Date.now()));
state("url", input("url"));
state("workspace", workspaceInput());
state("packages", input("packages") || "true");
state("report", input("report") || "true");
state("report-budget", input("report-budget") || "90");

const token = input("token");
if (token) console.log(`::add-mask::${token}`);

// A fork's pull request gets no OIDC token and no secrets: one notice instead of a failed request
// per lookup.
function isForkPullRequest() {
  if (!isPullRequest()) return false;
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

function warnAboutMisplacedWorkspace() {
  const workspace = workspaceInput();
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
selectTests({ client, home, env });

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
  [client, "flags", ...common, "--cas-path", paths.cas, "--workspace", workspaceInput(), "--link"],
  {
    encoding: "utf8",
  },
);
if (flags.status !== 0) disable("could not compute the xcodebuild settings");
if (flags.stderr.trim()) console.log(`::warning title=Warmbuild::${flags.stderr.trim()}`);

const previous = process.env.XCODE_XCCONFIG_FILE;

const lines = flags.stdout
  .split("\n")
  .filter(Boolean)
  .map((setting) => {
    const at = setting.indexOf("=");
    return `${setting.slice(0, at)} = ${setting.slice(at + 1)}`;
  });
writeFileSync(
  paths.xcconfig,
  [
    ...(previous ? [`#include "${previous}"`] : []),
    ...lines,
    ...typecheckLines({ client, home, env, previous }),
    "",
  ].join("\n"),
);

if (input("packages") !== "false") {
  const workspace = workspaceInput();
  const restore = ["packages", "restore", "--url", input("url"), "--workspace", workspace];
  spawnSync(process.execPath, [client, ...restore], {
    env,
    stdio: "inherit",
    timeout: PACKAGE_RESTORE_TIMEOUT_MS,
  });
}

append("GITHUB_ENV", `XCODE_XCCONFIG_FILE=${paths.xcconfig}`);
output("enabled", "true");
output("xcconfig", paths.xcconfig);
output("stats", paths.stats);
console.log(
  `Warmbuild: cache server on ${paths.socket}; xcodebuild picks it up through XCODE_XCCONFIG_FILE`,
);
