/**
 * Tests for security-review.mjs's pure verdict logic.
 *
 * The property under test: the model's stated `verdict` is NOT trusted over
 * the `findings[]` it carries. A response that names a `blocker` — "must fix
 * before push" — while stamping "approve" is self-contradictory, and the
 * severity wins. `important` deliberately does not flip; see validateVerdict.
 *
 * Run: `node --test scripts/security-review.test.mjs`
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateVerdict } from "./security-review.mjs";

const finding = (severity, over = {}) => ({
  severity,
  file: "backend/src/foo.ts",
  issue: "something is wrong",
  fix: "do the thing",
  ...over,
});

const payload = (over = {}) => ({
  verdict: "approve",
  justification: "looks fine",
  concerns: [],
  ...over,
});

test("approve with no findings stays approve", () => {
  const out = validateVerdict(payload());
  assert.equal(out.verdict, "approve");
  assert.equal(out.blockerOnApprove, false);
  assert.equal(out.importantOnApprove, false);
});

test("approve with an empty findings array stays approve", () => {
  const out = validateVerdict(payload({ findings: [] }));
  assert.equal(out.verdict, "approve");
});

test("a blocker forces reject even when the model said approve", () => {
  const out = validateVerdict(payload({ findings: [finding("blocker")] }));
  assert.equal(out.verdict, "reject");
  assert.equal(out.blockerOnApprove, true);
});

test("a blocker among other severities still forces reject", () => {
  const out = validateVerdict(
    payload({ findings: [finding("minor"), finding("blocker"), finding("important")] }),
  );
  assert.equal(out.verdict, "reject");
  assert.equal(out.blockerOnApprove, true);
});

test("important on an approve is flagged but does NOT block", () => {
  const out = validateVerdict(payload({ findings: [finding("important")] }));
  assert.equal(out.verdict, "approve");
  assert.equal(out.importantOnApprove, true);
  assert.equal(out.blockerOnApprove, false);
});

test("minor on an approve neither blocks nor flags", () => {
  const out = validateVerdict(payload({ findings: [finding("minor")] }));
  assert.equal(out.verdict, "approve");
  assert.equal(out.importantOnApprove, false);
});

test("an explicit reject stays reject and is not flagged as an override", () => {
  const out = validateVerdict(payload({ verdict: "reject", findings: [finding("blocker")] }));
  assert.equal(out.verdict, "reject");
  assert.equal(out.blockerOnApprove, false, "already rejected — nothing was overridden");
});

test("a malformed finding still fails shape validation", () => {
  assert.equal(validateVerdict(payload({ findings: [finding("catastrophic")] })), null);
  assert.equal(validateVerdict(payload({ findings: [{ severity: "blocker" }] })), null);
  assert.equal(validateVerdict(payload({ findings: "not-an-array" })), null);
});

test("a payload with a bad verdict value is rejected outright", () => {
  assert.equal(validateVerdict(payload({ verdict: "maybe" })), null);
  assert.equal(validateVerdict(null), null);
});

/**
 * Runs the real gate script in a throwaway repository holding one commit over
 * main and a plan, with stand-ins for `claude` and `gh` on PATH.
 */
function runGate(t, planText) {
  const root = mkdtempSync(join(tmpdir(), "security-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const prompts = join(root, "prompts.txt");

  cpSync(fileURLToPath(new URL(".", import.meta.url)), join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, ".claude"));
  writeFileSync(join(repo, ".claude", "PLAN.md"), planText);

  mkdirSync(bin);
  const answer = {
    structured_output: {
      verdict: "approve",
      justification: "fine",
      concerns: [],
      origin_clear: true,
      paragraph: "why",
    },
  };
  writeFileSync(
    join(bin, "claude"),
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(prompts)}, fs.readFileSync(0));
process.stdout.write(${JSON.stringify(JSON.stringify(answer))});
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  // A git hook exports GIT_DIR and friends, which would aim these commands at the real repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|REVIEW_BACKEND$)/.test(k)),
  );
  Object.assign(env, {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  });
  const git = (...args) => execFileSync("git", args, { cwd: repo, env });
  git("init", "--quiet", "--initial-branch=main");
  git("commit", "--quiet", "--allow-empty", "-m", "base");
  git("checkout", "--quiet", "-b", "feature");
  writeFileSync(join(repo, "file.txt"), "change\n");
  git("add", "file.txt");
  git("commit", "--quiet", "-m", "docs: change");

  const run = spawnSync(process.execPath, [join(repo, "scripts", "security-review.mjs")], {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  return { ...run, prompts: readFileSync(prompts, "utf8") };
}

test("an approved push with a plan passes, and the reviewer is shown the plan", (t) => {
  const run = runGate(t, "Deliver the marker task 4711.");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /APPROVE.*fine/);
  assert.match(
    run.prompts,
    /contract this work was dispatched against[^\n]*\nDeliver the marker task 4711\./,
  );
});
