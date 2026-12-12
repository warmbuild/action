import { appendFileSync } from "node:fs";

export const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

export const workspaceInput = () =>
  input("workspace") || process.env.GITHUB_WORKSPACE || process.cwd();

export const isPullRequest = () => (process.env.GITHUB_EVENT_NAME ?? "").startsWith("pull_request");

export const append = (file, line) => {
  try {
    // One line per entry: a newline in a value (a test name from a pull request) would start
    // another output or environment variable.
    appendFileSync(process.env[file], `${String(line).replace(/[\r\n]+/g, " ")}\n`);
  } catch {}
};

export const output = (name, value) => append("GITHUB_OUTPUT", `${name}=${value}`);
export const state = (name, value) => append("GITHUB_STATE", `${name}=${value}`);

export const disable = (why) => {
  console.log(`::warning title=Warmbuild::${why}; building without the cache`);
  output("enabled", "false");
  process.exit(0);
};
