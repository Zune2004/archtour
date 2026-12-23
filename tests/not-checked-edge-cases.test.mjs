import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const cli = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
const scratch = fileURLToPath(new URL("../.tmp/", import.meta.url));
const chartDir = "charts/app";
const chartFile = `${chartDir}/Chart.yaml`;
const valuesFile = `${chartDir}/values.yaml`;
const templateFile = `${chartDir}/templates/config.yaml`;
const composeFile = "docker-compose.yml";
const compose = "services:\n  web:\n    image: nginx:1.20\n";
const oversized = compose + "# " + "x".repeat(1024 * 1024) + "\n";
const sizeFlags = ["--max-file-size", "1"];
const template = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app-config\ndata:\n  url: {{ required \"url is required\" .Values.url | quote }}\n";

function chart(dir = chartDir, values = "url: example.invalid\n") {
  return {
    [`${dir}/Chart.yaml`]: "apiVersion: v2\nname: app\nversion: 0.1.0\n",
    [`${dir}/values.yaml`]: values,
    [`${dir}/templates/config.yaml`]: template,
  };
}

function policy(id, level) {
  return {
    ".archtour/rules.yml": `version: 1\nextends: [archtour:recommended]\nrules:\n  - id: ${id}\n    level: ${level}\n`,
  };
}

async function check(t, baseFiles, headFiles, flags = []) {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "review-142-143-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  function writeTree(name, files) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [relative, contents] of Object.entries(files)) {
      const file = path.join(dir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }
    return dir;
  }

  const base = writeTree("base tree", baseFiles);
  const head = writeTree("head tree", headFiles);
  // Run the CLI entry point with isolated argv, output, and exit status.
  const worker = new Worker(pathToFileURL(cli), {
    argv: ["check", base, head, "--json", ...flags],
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  let stdout = "";
  let stderr = "";
  worker.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  worker.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const status = await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", resolve);
  });

  const expectedStderr = baseFiles[".archtour/rules.yml"] === undefined
    ? "notice: base has no .archtour/, using the built-in recommended rules (a new policy applies after merge)\n"
    : "";
  assert.equal(stderr, expectedStderr);
  const report = JSON.parse(stdout);
  assert.equal(status, report.exitCode);
  return report;
}

function assertVerdict(report, exitCode, expected) {
  const findings = report.findings.map(({ ruleId, level, source }) => [source.file, ruleId, level]);
  const byPath = (a, b) => a.join("\0").localeCompare(b.join("\0"), "en");
  assert.deepEqual(
    { exitCode: report.exitCode, findings: findings.sort(byPath) },
    { exitCode, findings: expected.sort(byPath) },
  );
}

function chartReason(dir) {
  return `Helm chart ${dir} was not rendered (two-folder mode does not render Helm charts; render it in CI and scan the output)`;
}

function advisory(file) {
  return [file, "file-not-checked", "advisory"];
}

function blocking(file) {
  return [file, "changed-file-not-checked", "soft"];
}

test("deleting a whole chart reports its deleted non-template inputs as advisory", async t => {
  assertVerdict(await check(t, chart(), {}), 0, [advisory(chartFile), advisory(valuesFile)]);
});

test("moving a chart reports old inputs as advisory and blocks at the new path", async t => {
  const moved = "relocated/app";
  assertVerdict(await check(t, chart(), chart(moved)), 2, [
    advisory(chartFile),
    advisory(valuesFile),
    blocking(`${moved}/Chart.yaml`),
    blocking(`${moved}/templates/config.yaml`),
    blocking(`${moved}/values.yaml`),
  ]);
});

test("a nested subchart values edit names the subchart rather than its parent", async t => {
  const child = `${chartDir}/charts/dependency`;
  const childValues = `${child}/values.yaml`;
  const base = { ...chart(), ...chart(child) };
  const report = await check(t, base, { ...base, [childValues]: "url: other.invalid\n" });
  assertVerdict(report, 0, [advisory(childValues)]);
  assert.equal(report.findings[0].detail, chartReason(child));
});

test("an existing chart advisory does not downgrade a second new chart", async t => {
  const second = "charts/new";
  const base = chart(chartDir, "{}\n");
  const report = await check(t, base, { ...chart(chartDir, "replicas: 2\n"), ...chart(second, "{}\n") });
  assertVerdict(report, 2, [
    advisory(valuesFile),
    blocking(`${second}/Chart.yaml`),
    blocking(`${second}/templates/config.yaml`),
    blocking(`${second}/values.yaml`),
  ]);
});

test("removing a Helm ci values override reports the removed path", async t => {
  const file = `${chartDir}/ci/smoke-values.yaml`;
  const report = await check(t, { ...chart(), [file]: "replicas: 2\n" }, chart());
  assertVerdict(report, 0, [advisory(file)]);
  assert.equal(report.findings[0].detail, chartReason(chartDir));
});

test("retaining templates while deleting Chart.yaml reports the deleted metadata", async t => {
  const base = chart();
  const { [chartFile]: deletedMetadata, ...head } = base;
  const report = await check(t, base, head);
  assertVerdict(report, 0, [advisory(chartFile)]);
  assert.equal(report.findings[0].detail, chartReason(chartDir));
});

test("a plain manifest in a non-chart templates folder remains checkable", async t => {
  const file = "config/templates/config.yaml";
  const manifest = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config\ndata:\n  key: ";
  assertVerdict(await check(t, { [file]: manifest + "before\n" }, { [file]: manifest + "after\n" }), 0, []);
});

test("an edited YAML Helm template blocks even when it was skipped in base", async t => {
  const base = chart();
  const head = { ...base, [templateFile]: template.replace("app-config", "new-config") };
  assertVerdict(await check(t, base, head), 2, [blocking(templateFile)]);
});

// was a defect, fixed in rules.mjs
test("an edited YAML template that shrinks below the cap still blocks", async t => {
  const base = { ...chart(), [templateFile]: template + "# " + "x".repeat(1024 * 1024) + "\n" };
  const head = { ...chart(), [templateFile]: template.replace("app-config", "new-config") };
  assertVerdict(await check(t, base, head, sizeFlags), 2, [blocking(templateFile)]);
});

test("a newly oversized standalone file blocks", async t => {
  assertVerdict(await check(t, {}, { [composeFile]: oversized }, sizeFlags), 2, [blocking(composeFile)]);
});

test("a previously oversized file that now parses still reports unchecked base", async t => {
  assertVerdict(await check(t, { [composeFile]: oversized }, { [composeFile]: compose }, sizeFlags), 2, [
    [composeFile, "file-not-checked", "soft"],
  ]);
});

test("deleting an oversized standalone file produces no head skip", async t => {
  assertVerdict(await check(t, { [composeFile]: oversized }, {}, sizeFlags), 0, []);
});

test("an already oversized file edited to a different size produces one advisory", async t => {
  const report = await check(t, { [composeFile]: oversized }, { [composeFile]: oversized + "# more\n" }, sizeFlags);
  assertVerdict(report, 0, [advisory(composeFile)]);
});

test("a chart values file newly over the cap still blocks", async t => {
  const base = chart();
  const head = { ...base, [valuesFile]: base[valuesFile] + "# " + "x".repeat(1024 * 1024) + "\n" };
  const report = await check(t, base, head, sizeFlags);
  assertVerdict(report, 2, [blocking(valuesFile), advisory(valuesFile)]);
  const [size, render] = report.findings;
  assert.equal(size.detail, "File size exceeds 1 MB limit (1.0 MB)");
  assert.equal(render.detail, chartReason(chartDir));
});

test("base policy can suppress the advisory for a values-only edit", async t => {
  const settings = policy("file-not-checked", "off");
  const base = { ...settings, ...chart() };
  const head = { ...base, [valuesFile]: "url: changed.invalid\n" };
  assertVerdict(await check(t, base, head), 0, []);
});

test("base policy can lower new chart findings to advisory with exit zero", async t => {
  const settings = policy("changed-file-not-checked", "advisory");
  const report = await check(t, settings, { ...settings, ...chart() });
  assertVerdict(report, 0, [chartFile, templateFile, valuesFile].map(file => [
    file, "changed-file-not-checked", "advisory",
  ]));
});

test("paths with spaces use portable separators and keep the JSON verdict and finding shape", async t => {
  const dir = "helm packages/my chart";
  const file = `${dir}/values.yaml`;
  const base = chart(dir);
  const report = await check(t, base, { ...base, [file]: "url: changed.invalid\n" });
  assertVerdict(report, 0, [advisory(file)]);
  assert.deepEqual(Object.keys(report).sort(), [
    "celebrations", "exitCode", "findings", "needsHuman", "overrides", "summary", "verdict", "warnings",
  ]);
  assert.equal(report.verdict, "passed");
  assert.deepEqual(report.summary, {
    total: 1, blocking: 0, overridden: 0, excepted: 0, warnings: 1,
    hard: 0, soft: 0, warn: 0, advisory: 1,
  });
  const [finding] = report.findings;
  const detail = chartReason(dir);
  assert.deepEqual(finding.source, { file, line: 1 });
  assert.equal(finding.detail, detail);
  assert.equal(finding.message, `Candidate architecture file '${file}' was not checked (already not checked in the base): ${detail}`);
});

// found by the real-repo audit: a chart values.yaml that contains {{ }} (alert text) gets the generic template skip reason
test("a chart values.yaml containing braces is advisory once when only its value changes", async t => {
  const alert = 'alert: "{{ $labels.job }} is down"\n';
  const base = chart(chartDir, "replicas: 1\n" + alert);
  const head = chart(chartDir, "replicas: 2\n" + alert);
  assertVerdict(await check(t, base, head), 0, [advisory(valuesFile)]);
});
