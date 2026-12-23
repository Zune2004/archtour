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

test("an edited Helm helper template must block like an edited YAML template", async t => {
  const helper = `${chartDir}/templates/_helpers.tpl`;
  const base = {
    ...chart(),
    [templateFile]: template.replace("app-config", '{{ include "app.name" . }}'),
    [helper]: '{{- define "app.name" -}}before{{- end -}}\n',
  };
  const head = { ...base, [helper]: '{{- define "app.name" -}}after{{- end -}}\n' };
  assertVerdict(await check(t, base, head), 2, [blocking(helper)]);
});

test("an already oversized file edited to the same byte length still produces an advisory", async t => {
  const changed = oversized.replace("nginx:1.20", "nginx:1.21");
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(oversized));
  assert.notEqual(changed, oversized);
  const report = await check(t, { [composeFile]: oversized }, { [composeFile]: changed }, sizeFlags);
  assertVerdict(report, 0, [advisory(composeFile)]);
});
