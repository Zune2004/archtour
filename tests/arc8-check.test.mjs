import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).version;
const chart = "charts/app";
const template = chart + "/templates/config.yaml";
const yamlAPI = "openapi: 3.0.0\npaths:\n  /r5:\n    get: {}\n";
const jsonAPI = '{"openapi":"3.0.0","paths":{"/r5":{"get":{}}}}';
const portRule = "no-all-interfaces-port-binding";
const hostRule = "no-host-network";
const advisory = (previous, n) => 'baseline.json was written by an older Archtour (' + previous +
  '); this version finds ' + n + ' older problems it did not count. Run "archtour baseline ." and commit the file.';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return result;
}

function git(dir, ...args) {
  const result = run("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.autocrlf=false", "-c", "commit.gpgSign=false", ...args], dir);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function write(dir, file, content) {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function fixture(t, mode, base, updates, { before, after } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arc8-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gitMode = mode === "git";
  const head = path.join(root, "head");
  const from = gitMode ? head : path.join(root, "base");
  fs.mkdirSync(head);
  if (gitMode) git(head, "init", "-q");
  for (const [file, content] of Object.entries(base)) {
    write(from, file, content);
    if (!gitMode && !(file in updates)) write(head, file, content);
  }
  before?.(from);
  if (gitMode) {
    git(head, "add", "-A");
    git(head, "commit", "-qm", "fixture base");
  }
  for (const [file, content] of Object.entries(updates)) {
    if (content !== null) write(head, file, content);
    else if (gitMode) fs.unlinkSync(path.join(head, file));
  }
  after?.(head);
  return {
    root, from, head,
    check(flags = [], format = "json") {
      if (gitMode) git(head, "add", "-A");
      const args = gitMode ? [head, "--changed-from", "HEAD"] : [from, head];
      const helm = flags.includes("--render-helm") ? [] : ["--render-helm", "off"];
      const result = run(process.execPath, [cliPath, "check", ...args, ...helm, ...flags,
        ...(format === "json" ? ["--json"] : [])], root);
      if (format !== "json") return result;
      assert.ok(result.stdout, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(result.status, report.exitCode, result.stderr);
      return report;
    }
  };
}

function coverage(report, exitCode, file, reason) {
  assert.equal(report.exitCode, exitCode, JSON.stringify(report.findings));
  assert.equal(report.verdict, exitCode === 0 ? "passed" : exitCode === 2 ? "warning" : "failed");
  assert.equal(report.needsHuman.value, true);
  assert.ok(report.needsHuman.reasons.includes("not read: " + file + " (" + reason + ")"),
    JSON.stringify(report.needsHuman));
}

const huge = " ".repeat(1024 * 1024);
const oversized = {
  "openapi.yaml": yamlAPI + huge,
  "openapi.json": jsonAPI + huge,
  "schema.proto": 'syntax = "proto3";\nmessage R5 {}\n' + huge,
  "migrations/001.sql": "CREATE TABLE r5 (id INT);\n" + huge
};

const configMap = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: config\ndata:\n  key: {{ .Values.key | quote }}\n";
const chartFiles = {
  [chart + "/Chart.yaml"]: "apiVersion: v2\nname: app\nversion: 0.1.0\n",
  [chart + "/values.yaml"]: "key: before\n",
  [template]: configMap
};
const helmReason = "Helm template: render with `helm template` and scan the output";
const folderReason = "in a folder Archtour skips by default (fixtures/); use --include-tests or the paths input to check it";
const linkReason = "symbolic link: link targets are not read";

function trySymlink(t, dir, file) {
  try {
    fs.symlinkSync("target.txt", path.join(dir, file), "file");
    return true;
  } catch (err) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(err.code)) {
      t.skip("file symlinks are unavailable: " + err.code);
      return false;
    }
    throw err;
  }
}

for (const mode of ["git", "folder"]) {
  test(mode + " coverage: same-size over-cap edits in YAML, JSON, proto and SQL", t => {
    const updates = Object.fromEntries(Object.entries(oversized).map(([file, text]) =>
      [file, text.replace(/r5/i, "q5")]));
    const f = fixture(t, mode, oversized, updates);
    const flags = ["--max-file-size", "1"];
    const result = f.check(flags);
    const sizeReason = "File size exceeds 1 MB limit (1.0 MB)";
    for (const file of Object.keys(updates)) coverage(result, 2, file, sizeReason);
    assert.deepEqual(result.findings.map(x => [x.source.file, x.ruleId, x.level]).sort(),
      Object.keys(updates).sort().map(file => [file, "changed-file-not-checked", "soft"]));
    const markdown = f.check(flags, "markdown");
    assert.equal(markdown.status, 2);
    assert.ok(markdown.stdout.includes(sizeReason), markdown.stdout);
  });

  test(mode + " coverage: binary, parse error and non-candidates", t => {
    const f = fixture(t, mode, { "openapi.json": jsonAPI }, {
      "binary.yaml": Buffer.from([1, 0, 3]),
      "openapi.json": '{"openapi":"3.0.0","paths":',
      "source.js": Buffer.from([0, 1]),
      "notes.txt": Buffer.from([0, 1])
    });
    const report = f.check();
    coverage(report, 2, "binary.yaml", "Binary file: use a UTF-8 text file to have it checked");
    assert.match(report.needsHuman.reasons.find(r => r.startsWith("not read: openapi.json")),
      /^not read: openapi\.json \(Failed to parse OpenAPI document in openapi\.json: [\s\S]+\)$/);
    assert.ok(report.needsHuman.reasons.every(reason => !/source\.js|notes\.txt/.test(reason)));
  });

  test(mode + " coverage: UTF-16 with a byte-order mark is read", t => {
    const service = "services:\n  web:\n    image: nginx:1.27\n";
    for (const encode of [s => Buffer.from("\uFEFF" + s, "utf16le"), s => Buffer.from("\uFEFF" + s, "utf16le").swap16()]) {
      const f = fixture(t, mode, { "compose.yaml": encode(service), "openapi.yaml": encode(yamlAPI) },
        { "compose.yaml": encode(service + "    privileged: true\n"), "openapi.yaml": encode(yamlAPI + "# note\n") });
      assert.deepEqual(f.check().findings.map(x => x.ruleId), ["no-privileged-containers"]);
    }
  });

  test(mode + " coverage: a deleted migration blocks by its name, a renamed one by its new file", t => {
    const file = "migrations/001.sql";
    const nul = Buffer.from("CREATE TABLE a (id INT);\n-- \0\n");
    const f = fixture(t, mode, { [file]: nul, "migrations/002.sql": oversized["migrations/001.sql"] }, { [file]: null, "migrations/002.sql": null });
    const report = f.check(["--max-file-size", "1"]);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.findings.map(x => [x.source.file, x.ruleId]).sort(),
      [[file, "sql-no-migration-edited"], ["migrations/002.sql", "sql-no-migration-edited"]]);
  });

  test(mode + " coverage: a comment in a chart values file with a NUL byte is a notice", t => {
    const values = chart + "/values.yaml";
    const bytes = note => Buffer.from("key: before\n# " + note + " \0\n");
    const f = fixture(t, "folder", { ...chartFiles, [values]: bytes("a") }, { [values]: bytes("b") });
    assert.equal(f.check().exitCode, 0);
  });

  test(mode + " coverage: a Latin-1 comment does not switch the rules off", t => {
    const latin = text => Buffer.from("# caf\xe9\n" + text, "latin1");
    const service = "services:\n  web:\n    image: nginx:1.27\n";
    const f = fixture(t, mode, { "compose.yaml": latin(service) }, { "compose.yaml": latin(service + "    privileged: true\n") });
    assert.deepEqual(f.check().findings.map(x => x.ruleId), ["no-privileged-containers"]);
    const migration = { "migrations/001.sql": "CREATE TABLE a (id INT);\n" };
    const harmless = fixture(t, mode, migration, { "migrations/002.sql": Buffer.from("-- \xe9t\xe9\nCREATE TABLE b (id INT);\n", "latin1") });
    assert.deepEqual(harmless.check().findings, []);
  });

  test(mode + " coverage: skipped folder, unread base, and an off policy", t => {
    const skipped = fixture(t, mode, { "README.md": "example" }, { "fixtures/openapi.yaml": yamlAPI, "fixtures/plain.txt": "plain" });
    const report = skipped.check();
    coverage(report, 0, "fixtures/openapi.yaml", folderReason);
    assert.deepEqual(report.needsHuman.reasons, ["not read: fixtures/openapi.yaml (" + folderReason + ")"]);
    const off = ".archtour/rules.yml";
    const base = {
      [off]: 'version: 1\nextends: [archtour:recommended]\nrules:\n  - id: changed-file-not-checked\n    level: "off"\n',
      "openapi.yaml": oversized["openapi.yaml"]
    };
    for (const contents of [null, oversized["openapi.yaml"].replace("/r5", "/q5")]) {
      const f = fixture(t, mode, base, { "openapi.yaml": contents });
      const result = f.check(["--max-file-size", "1"]);
      coverage(result, 0, "openapi.yaml", "File size exceeds 1 MB limit (1.0 MB)");
      assert.deepEqual(result.findings, []);
    }
  });

  test(mode + " coverage: candidate file symlink", t => {
    let made;
    const f = fixture(t, mode, { "target.txt": "target" }, {}, {
      after: dir => { made = trySymlink(t, dir, "openapi.yaml"); }
    });
    if (!made) return;
    coverage(f.check(), 2, "openapi.yaml", linkReason);
  });

  test(mode + " coverage: Helm template and value changes with rendering off", t => {
    const f = fixture(t, mode, chartFiles, { [template]: configMap.replace("name: config", "name: updated") });
    coverage(f.check(), 2, template, helmReason);
    const values = chart + "/values.yaml";
    const v = fixture(t, mode, chartFiles, { [values]: "key: after\n" });
    const reason = mode === "git"
      ? "Helm chart charts/app was not rendered (helm not found or --render-helm off); a change to values.yaml can change every manifest"
      : "Helm chart charts/app was not rendered (two-folder mode does not render Helm charts; render it in CI and scan the output)";
    coverage(v.check(), mode === "git" ? 2 : 0, values, reason);
    const plain = fixture(t, mode, chartFiles, { [chart + "/README.md"]: "chart notes" }).check();
    assert.equal(plain.exitCode, 0);
    assert.deepEqual(plain.needsHuman, { value: false, reasons: [] });
  });
}

test("an oversized file that differs only in CRLF line ends is not a change", t => {
  const file = "migrations/001.sql";
  const text = "CREATE TABLE a (id INT);\n" + "-- pad\n".repeat(160000);
  const f = fixture(t, "git", { [file]: text },
    { [file]: text.replaceAll("\n", "\r\n"), "migrations/002.sql": "CREATE TABLE b (id INT);\n" });
  assert.deepEqual(f.check(["--max-file-size", "1"]).findings, []);
});

test("git coverage: changed submodule with an ordinary directory name", t => {
  const f = fixture(t, "git", { "README.md": "example" }, {});
  const add = () => git(f.head, "update-index", "--add", "--cacheinfo", "160000," + git(f.head, "rev-parse", "HEAD") + ",component");
  git(f.head, "commit", "--allow-empty", "-qm", "first submodule target");
  // The link can point at commits in this fixture. No checkout or network is needed.
  fs.mkdirSync(path.join(f.head, "component"));
  add();
  const result = run(process.execPath, [cliPath, "check", f.head, "--changed-from", "HEAD", "--render-helm", "off", "--json"], f.root);
  assert.equal(result.status, 2, result.stderr);
  coverage(JSON.parse(result.stdout), 2, "component", "Git submodule: contents are not checked");
  // Moving a submodule that the base already has is a notice, not a block.
  git(f.head, "commit", "-qm", "add submodule");
  add();
  const moved = run(process.execPath, [cliPath, "check", f.head, "--changed-from", "HEAD", "--render-helm", "off", "--json"], f.root);
  coverage(JSON.parse(moved.stdout), 0, "component", "Git submodule: contents are not checked");
});

test("git coverage: every file behind the 20-item notice cap needs review", t => {
  const updates = Object.fromEntries(Array.from({ length: 23 }, (_, i) =>
    ["migrations/" + String(i).padStart(2, "0") + ".py", "# migration"]));
  const result = fixture(t, "git", { "README.md": "example" }, updates).check();
  const reason = "migration written in code is not read; only .sql migrations are checked, so move this change into a .sql migration or check it another way";
  for (const file of Object.keys(updates)) coverage(result, 0, file, reason);
  assert.equal(result.findings.length, 21);
  assert.equal(result.findings.find(x => x.source.file === "(other changed files)").message,
    "3 more changed files were not checked; only the first 20 are listed");
});

function compose(extra) {
  return "services:\n  web:\n    image: nginx\n" + extra;
}
const port = compose('    ports: ["[::]:8080:80"]\n');
const host = compose("    network_mode: ${N:-host}\n");
const harmless = "  extra:\n    image: nginx\n";
const newPort = '    ports: ["[::]:8081:80"]\n';
const baselineFile = ".archtour/baseline.json";

function ratchets(result) {
  return result.findings.filter(f => f.message.startsWith("ratchet: ")).map(f => f.message);
}

for (const mode of ["git", "folder"]) {
  test(mode + " ratchet: old IPv6 and host-network debt on an unrelated edit yields one advisory", t => {
    for (const [stored, previous] of [[{}, "unknown"], [{ archtourVersion: "0.5.0" }, "0.5.0"]]) {
      const f = fixture(t, mode, {
        [baselineFile]: JSON.stringify(stored),
        "compose.yaml": port, "service/compose.yaml": host
      }, { "compose.yaml": port + harmless, "service/compose.yaml": host + harmless });
      // Use a committed PR in addition to the working-tree examples below.
      if (mode === "git") {
        git(f.head, "add", "-A");
        git(f.head, "commit", "-qm", "fixture head");
        const r = run(process.execPath, [cliPath, "check", f.head, "--changed-from", "HEAD~1",
          "--render-helm", "off"], f.root);
        assert.equal(r.status, 0, r.stderr + r.stdout);
        assert.deepEqual(r.stdout.split(/\r?\n/).filter(line => line.startsWith("baseline.json")), [advisory(previous, 2)]);
      } else {
        const result = f.check();
        assert.equal(result.exitCode, 0);
        assert.deepEqual(ratchets(result), []);
        assert.deepEqual(result.warnings, [{ message: advisory(previous, 2) }]);
      }
    }
  });

  test(mode + " ratchet: real port increase shows current-reader base count", t => {
    const result = fixture(t, mode, {
      [baselineFile]: "{}", "compose.yaml": port, "service/compose.yaml": host
    }, { "compose.yaml": port + harmless + newPort, "service/compose.yaml": host + harmless }).check();
    assert.equal(result.exitCode, 2);
    assert.deepEqual(ratchets(result), ["ratchet: " + portRule + " 1 -> 2"]);
    assert.deepEqual(result.warnings, [{ message: advisory("unknown", 1) }]);
  });

  test(mode + " ratchet: moved problem, renamed file and deleted file use the full base", t => {
    const result = fixture(t, mode, {
      [baselineFile]: "{}", "compose.yaml": port, "move/compose.yaml": compose(""),
      "old/compose.yaml": host, "removed/compose.yaml": port
    }, {
      "compose.yaml": compose(""), "move/compose.yaml": port,
      "old/compose.yaml": null, "new/compose.yaml": host, "removed/compose.yaml": null,
      "replacement/compose.yaml": port
    }).check();
    assert.deepEqual(ratchets(result), []);
    assert.deepEqual(result.warnings, [{ message: advisory("unknown", 3) }]);
  });

  test(mode + " ratchet: current-version counts stay strict and imported counts are untouched", t => {
    const strict = fixture(t, mode, {
      [baselineFile]: JSON.stringify({ archtourVersion: version }), "compose.yaml": host
    }, { "compose.yaml": host + harmless }).check();
    assert.equal(strict.exitCode, 2);
    assert.deepEqual(ratchets(strict), ["ratchet: " + hostRule + " 0 -> 1"]);
    assert.deepEqual(strict.warnings, []);
    const f = fixture(t, mode, { [baselineFile]: "{}" }, { "README.md": "test" });
    const input = fileURLToPath(new URL("./fixtures/import/squawk-ban-drop-column.json", import.meta.url));
    const imported = f.check(["--import", "squawk:" + input]);
    assert.deepEqual(ratchets(imported), ["ratchet: squawk/ban-drop-column 0 -> 1"]);
    assert.deepEqual(imported.warnings, []);
  });
}

test("state ratchet still blocks in strict mode and reports legacy baseline drift", t => {
  const f = fixture(t, "folder", { [baselineFile]: "{}", "compose.yaml": port }, {});
  const result = run(process.execPath, [cliPath, "check", "--state", f.head, "--strict", "--json"], f.root);
  assert.equal(result.status, 2, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(ratchets(report), ["ratchet: " + portRule + " 0 -> 1"]);
  assert.deepEqual(report.warnings, [{ message: advisory("unknown", 1) }]);
});

test("Helm renders a template edit without unvendored dependencies and reports one advisory", t => {
  const helm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
  if (helm.status !== 0) return t.skip("helm is not available");
  const graph = chartFiles[chart + "/Chart.yaml"] +
    "dependencies:\n  - name: redis\n    version: 1.0.0\n    repository: https://example.invalid/charts\n";
  const f = fixture(t, "git", { ...chartFiles, [chart + "/Chart.yaml"]: graph }, {
    [template]: configMap.replace("name: config", "name: edited")
  });
  const result = f.check(["--render-helm", "on"]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.findings.map(x => [x.ruleId, x.level, x.message]), [
    ["file-not-checked", "advisory", "Helm chart charts/app: dependencies not vendored, rendered without them: redis (https://example.invalid/charts); vendor them in charts/ to check them"]
  ]);
});

test("baseline version metadata does not create a policy count change", t => {
  const f = fixture(t, "git", {
    [baselineFile]: JSON.stringify({ [hostRule]: 1 }),
    "compose.yaml": host
  }, {});
  const written = run(process.execPath, [cliPath, "baseline", f.head], f.root);
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.head, baselineFile), "utf8")),
    { archtourVersion: version, [hostRule]: 1 });
  git(f.head, "add", "-A");
  git(f.head, "commit", "-qm", "record baseline version");
  const checked = run(process.execPath, [cliPath, "check", f.head, "--changed-from", "HEAD~1",
    "--render-helm", "off", "--json"], f.root);
  assert.equal(checked.status, 0, checked.stderr);
  assert.ok(JSON.parse(checked.stdout).findings.every(f => f.ruleId !== "policy-changed"));
  const audit = run(process.execPath, [cliPath, "policy-log", f.head, "--json"], f.root);
  assert.equal(audit.status, 0, audit.stderr);
  const report = JSON.parse(audit.stdout);
  assert.deepEqual(report.events.filter(e => e.file === baselineFile).map(e => [e.kind, e.key, e.after]),
    [["baseline-raised", hostRule, 1]]);
  assert.deepEqual(report.warnings, []);
});

test("an old baseline does not block when the pull request also touches a file over the size cap", t => {
  const f = fixture(t, "git", {
    [baselineFile]: "{}", "compose.yaml": port,
    "oversized/openapi.yaml": oversized["openapi.yaml"]
  }, { "compose.yaml": port + harmless, "oversized/openapi.yaml": null });
  const report = f.check(["--max-file-size", "1"]);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(ratchets(report), []);
  assert.equal(report.needsHuman.value, true);
  assert.equal(report.needsHuman.reasons.length, 1);
  assert.match(report.needsHuman.reasons[0], /^not read: oversized\/openapi\.yaml/);

  write(f.head, "compose.yaml", port + harmless + '  third:\n    image: nginx:1.27\n    ports: ["9000:9000"]\n');
  const worse = f.check(["--max-file-size", "1"]);
  assert.equal(worse.exitCode, 2);
  assert.deepEqual(ratchets(worse), ["ratchet: " + portRule + " 1 -> 2"]);
});
