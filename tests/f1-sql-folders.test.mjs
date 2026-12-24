import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../tools/cli.mjs", import.meta.url));
const create = "CREATE TABLE users (id integer, email varchar(200));";
const drop = "DROP TABLE users;";
const change = "ALTER TABLE users ALTER COLUMN email TYPE varchar(20); ALTER TABLE users ADD COLUMN age integer NOT NULL; CREATE INDEX ix_users ON users(email);";
const tableDrop = file => [["sql-no-drop-table", "db.table:users", file]];
const risks = file => [
  ["sql-type-narrowed", "db.column:users.email", file],
  ["sql-not-null-without-default", "db.column:users.age", file],
  ["sql-index-without-concurrently", "db.table:users", file]
];

function scenario(name, before, updates, expected, flags = []) {
  test(name, t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-folders-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const base = path.join(tmp, "base");
    const head = path.join(tmp, "head");
    function write(root, files) {
      for (const [file, sql] of Object.entries(files)) {
        const dest = path.join(root, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, sql);
      }
    }
    write(base, before);
    write(head, before);
    const git = (...args) => execFileSync("git", args, { cwd: head });
    function commit(message) {
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", message);
    }
    git("init", "-q");
    commit("base");
    write(head, updates);
    commit("head");
    for (const args of [["--changed-from", "HEAD~1", "."], [base, head]]) {
      const run = spawnSync(process.execPath, [cli, "check", ...args, "--json", ...flags], { cwd: head, encoding: "utf8" });
      if (run.error) throw run.error;
      assert.ok([0, 1, 2].includes(run.status), run.stderr);
      const rows = JSON.parse(run.stdout).findings.map(f => [f.ruleId, f.event.entityId, f.source.file]);
      assert.deepEqual(rows, expected, args.join(" "));
    }
  });
}

const init = { "migrations/001/up.sql": create };
const up = "migrations/002/up.sql";
const down = "migrations/002/down.sql";
scenario("nullable column rollback", init, {
  [up]: "ALTER TABLE users ADD COLUMN note text;",
  [down]: "ALTER TABLE users DROP COLUMN note;"
}, []);
scenario("new table rollback", init, {
  "migrations/002/UP.sql": "CREATE TABLE posts (id int);",
  "migrations/002/Down.SQL": "DROP TABLE posts;"
}, []);
scenario("forward column drop", init, { [up]: "ALTER TABLE users DROP COLUMN email;" },
  [["sql-no-drop-column", "db.column:users.email", up]]);
scenario("standalone down", init, { [down]: drop }, tableDrop(down));
scenario("edited rollback", { ...init, "migrations/001/down.sql": "-- old" },
  { "migrations/001/down.sql": drop }, []);
for (const [name, first, next, flags] of [
  ["flat", "migration/001.sql", "migration/002.sql"],
  ["singular Prisma", "packages/database/migration/2024_x/migration.sql", "packages/database/migration/2025_x/migration.sql"],
  ["years", "db/migrations/2024/create.sql", "db/migrations/2025/edit.sql"],
  ["configured root", "custom/1/up.sql", "custom/2/up.sql", ["--migration-dir", "custom"]]
]) scenario(name, { [first]: create }, { [next]: change }, risks(next), flags);
const loneDown = { "migrations/002/down.sql": "DROP TABLE flags;" };
scenario("up.sql added beside an unchanged down.sql", loneDown, { [up]: "CREATE TABLE flags (id int);" }, []);
scenario("up.sql added beside an edited down.sql", loneDown,
  { [up]: "CREATE TABLE flags (id int);", [down]: "DROP TABLE users;" }, [["sql-no-migration-edited", "sql.migration:" + up, up]]);
const mysql = "migrations/mysql/002.sql";
scenario("parallel dialects", { "migrations/postgres/001.sql": create, "migrations/mysql/001.sql": create },
  { [mysql]: drop }, tableDrop(mysql));

test("numbered folder threshold and parallel copies", async t => {
  const { expandDirectoryCandidates } = await import("../tools/changed.mjs");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-threshold-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  function add(folder) {
    const dir = path.join(repo, "migrations", folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "up.sql"), create);
  }
  for (const folder of ["1", "2", "clustered", "unclustered"]) add(folder);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const expand = folder => expandDirectoryCandidates(repo, "HEAD", [`migrations/${folder}/up.sql`]);
  assert.deepEqual(await expand("2"), [
    "migrations/1/up.sql", "migrations/2/up.sql", "migrations/clustered/up.sql", "migrations/unclustered/up.sql"
  ]);
  assert.deepEqual(await expand("clustered"), ["migrations/clustered/up.sql"]);
  add("other");
  assert.deepEqual(await expand("2"), ["migrations/2/up.sql"]);
});

scenario("Prisma folders without numbers", { "prisma/migrations/a_init/migration.sql": create },
  { "prisma/migrations/b_change/migration.sql": change }, risks("prisma/migrations/b_change/migration.sql"));
