import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { applyExceptions, diffPolicy, evaluateRules, getExitCode, loadExceptionsFile } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const dev = "dev/web.yaml";
const prod = "prod/web.yaml";
const rule = "no-k8s-privileged-containers";
const entity = "Deployment/default/web/web";
const now = "2026-12-24";
const policyPath = ".archtour/exceptions.yml";
const scoped = '  file: "dev/**"\n';
const tuple = file => [rule, entity, file];
const tuples = findings => findings.map(f => [
  f.ruleId,
  f.event?.entityId ?? null,
  f.ruleId === "exception-expired" && f.source?.file
    ? path.relative(path.dirname(path.dirname(f.source.file)), f.source.file).replace(/\\/g, "/")
    : f.source?.file ?? null
]);
const warning = `Warning: Exception for rule "${rule}" (target: "${entity}") covers findings in 2 files: ${dev}, ${prod}. Consider adding "file:" glob to limit scope.`;

function deployment(privileged = false) {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      securityContext:
        runAsNonRoot: true
      containers:
        - name: web
          image: nginx:1
          securityContext:
            privileged: ${privileged}
            allowPrivilegeEscalation: false
          resources:
            limits:
              cpu: 100m
              memory: 64Mi
`;
}

function policy(fileField = "", expires = "2027-06-01") {
  return `- rule: ${rule}
  target: "${entity}"
${fileField}  reason: "Approved debugging"
  owner: "@platform"
  expires: "${expires}"
`;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f1-exception-file-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function writeFile(dir, file, content) {
  const destination = path.join(dir, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
}

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function checkGit(t, content, privilegedFiles) {
  const dir = tempDir(t);
  git(dir, "init");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "commit.gpgSign", "false");
  git(dir, "config", "core.autocrlf", "false");
  for (const file of [dev, prod]) writeFile(dir, file, deployment());
  writeFile(dir, policyPath, content);
  const commit = message => {
    git(dir, "add", "-A");
    git(dir, "commit", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const base = commit("Base deployments and exception");
  for (const file of privilegedFiles) writeFile(dir, file, deployment(true));
  commit("Enable privileged containers");

  const result = spawnSync(process.execPath, [
    path.resolve("tools/cli.mjs"), "check", "--changed-from", base, dir,
    "--render-helm", "off", "--now", now, "--json"
  ], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

function checkResult(result, exitCode, expectedFindings, expectedExcepted, expectedWarnings = []) {
  assert.equal(result.status, exitCode, result.stderr);
  const { findings } = JSON.parse(result.stdout);
  assert.deepEqual(tuples(findings), expectedFindings);
  assert.deepEqual(tuples(findings.filter(f => f.excepted)), expectedExcepted);
  assert.deepEqual(result.stderr.trim().split(/\r?\n/).filter(line => line.startsWith("Warning:")), expectedWarnings);
  return findings;
}

test("git: dev scope leaves the newly privileged prod deployment blocking", t => {
  checkResult(checkGit(t, policy(scoped), [prod]), 1, [tuple(prod)], []);
});

test("git: dev scope excepts the newly privileged dev deployment", t => {
  const [finding] = checkResult(checkGit(t, policy(scoped), [dev]), 0, [tuple(dev)], [tuple(dev)]);
  assert.equal(finding.exception.fileGlob, "dev/**");
});

test("git: an unscoped exception excepts prod without a warning for one file", t => {
  checkResult(checkGit(t, policy(), [prod]), 0, [tuple(prod)], [tuple(prod)]);
});

test("git: an unscoped exception warns once for both files of a merged finding", t => {
  const [finding] = checkResult(checkGit(t, policy(), [dev, prod]), 0, [tuple(dev)], [tuple(dev)], [warning]);
  assert.deepEqual(finding.sources.map(source => source.file), [dev, prod]);
});

for (const [name, field] of [["empty", '""'], ["numeric", "5"]]) {
  test(`git: a file field with an ${name === "empty" ? "empty string" : "integer"} value is rejected before the exception can apply`, t => {
    const result = checkGit(t, policy(`  file: ${field}\n`), [prod]);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /archtour: Invalid exception entry in "[^"]*[/\\]exceptions\.yml" at line 1: "file" must be a non-empty string/);
  });
}

test("git: dev scope leaves a merged finding active when a source is outside dev", t => {
  const [finding] = checkResult(checkGit(t, policy(scoped), [dev, prod]), 1, [tuple(dev)], []);
  assert.deepEqual(finding.sources.map(source => source.file), [dev, prod]);
});

test("git: an expired dev exception reports expiry and leaves the finding active", t => {
  const findings = checkResult(checkGit(t, policy(scoped, "2026-12-23"), [dev]), 1,
    [tuple(dev), ["exception-expired", null, policyPath]], []);
  const expired = findings[1];
  assert.match(expired.source.file, /[/\\]\.archtour[/\\]exceptions\.yml$/);
  assert.equal(expired.level, "warn");
  assert.equal(expired.message, `Exception for rule '${rule}' and target '${entity}' expired on 2026-12-23`);
});

function loadPolicy(t, content) {
  const dir = tempDir(t);
  writeFile(dir, policyPath, content);
  return loadExceptionsFile(path.join(dir, policyPath), { now }).exceptions;
}

function evaluate(privilegedFiles) {
  const files = enabled => [dev, prod].map(file => ({ path: file, content: deployment(enabled.includes(file)) }));
  const base = extractFacts(files([]));
  const head = extractFacts(files(privilegedFiles));
  assert.deepEqual(base.parseErrors, []);
  assert.deepEqual(head.parseErrors, []);
  return evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head).findings;
}

test("module: a Windows-style finding path matches the dev glob", t => {
  const findings = evaluate([dev]);
  const windowsDev = "dev\\web.yaml";
  findings[0].source = { ...findings[0].source, file: windowsDev };
  applyExceptions(findings, loadPolicy(t, policy(scoped)));
  assert.deepEqual(tuples(findings), [tuple(windowsDev)]);
  assert.deepEqual(tuples(findings.filter(f => f.excepted)), [tuple(windowsDev)]);
  assert.equal(getExitCode(findings), 0);
});

test("module: an unscoped exception names all files in a real merged finding", t => {
  const findings = evaluate([dev, prod]);
  const warnings = [];
  applyExceptions(findings, loadPolicy(t, policy()), warnings);
  assert.deepEqual(tuples(findings), [tuple(dev)]);
  assert.deepEqual(findings[0].sources.map(source => source.file), [dev, prod]);
  assert.deepEqual(tuples(findings.filter(f => f.excepted)), [tuple(dev)]);
  assert.deepEqual(warnings, [warning]);
  assert.equal(getExitCode(findings), 0);
});

test("module: a scoped exception cannot apply to a finding with no source file", t => {
  const findings = evaluate([dev]);
  delete findings[0].source;
  applyExceptions(findings, loadPolicy(t, policy(scoped)));
  assert.deepEqual(tuples(findings), [tuple(null)]);
  assert.deepEqual(tuples(findings.filter(f => f.excepted)), []);
  assert.equal(getExitCode(findings), 1);
});

test("module: scoped and unscoped entries for the same target account for their own files", t => {
  // Evaluate the changes separately so the production and development findings stay distinct.
  const findings = [...evaluate([dev]), ...evaluate([prod])];
  const exceptions = loadPolicy(t, policy(scoped) + policy());
  const warnings = [];
  applyExceptions(findings, exceptions, warnings);
  assert.deepEqual(tuples(findings), [tuple(dev), tuple(prod)]);
  assert.deepEqual(tuples(findings.filter(f => f.excepted)), [tuple(dev), tuple(prod)]);
  assert.deepEqual(findings.map(f => [f.exception.line, f.exception.fileGlob]), [[1, "dev/**"], [7, undefined]]);
  assert.deepEqual(warnings, []);
});

test("module: removing an exception file scope is a policy loosening", t => {
  const base = tempDir(t);
  const head = tempDir(t);
  writeFile(base, policyPath, policy(scoped));
  writeFile(head, policyPath, policy());
  const { loosening } = diffPolicy(base, head, { now });
  assert.deepEqual(loosening.map(change => [change.type, change.ruleId, change.description]), [
    ["exception-added", rule, `Exception added for rule "${rule}" (target: "${entity}", expires: 2027-06-01)`]
  ]);
});

test("git: policy-log shows a dropped file scope as a weakened change", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-exc-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.org", ...args], { cwd: dir });
  const entry = file => `- rule: no-k8s-privileged-containers\n  target: "Deployment/*"\n${file}  reason: r\n  owner: "@a"\n  expires: "2027-01-31"\n`;
  const commit = body => {
    fs.mkdirSync(path.join(dir, ".archtour"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".archtour/exceptions.yml"), body);
    git("add", "."); git("commit", "-qm", "policy");
  };
  git("init", "-q");
  commit(entry('  file: "dev/**"\n'));
  commit(entry(""));
  const cliPath = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
  const log = JSON.parse(execFileSync(process.execPath, [cliPath, "policy-log", dir, "--json"], { encoding: "utf8" }));
  const key = "no-k8s-privileged-containers Deployment/*";
  assert.deepEqual(log.events.map(e => [e.kind, e.key, e.weakened]).sort(), [
    ["exception-added", `${key} file:dev/**`, true],
    ["exception-added", key, true],
    ["exception-removed", `${key} file:dev/**`, false]
  ]);
});
