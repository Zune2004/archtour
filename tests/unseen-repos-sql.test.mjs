import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const constraintRule = "sql-constraint-on-existing-rows";
const initial = { path: "migrations/0001_init.sql", content: "CREATE TABLE t (a text); CREATE TABLE u (id int PRIMARY KEY);" };
const added = (content, path = "migrations/0002_change.sql") => ({ path, content });

function findings(baseFiles, headFiles) {
  const base = extractFacts(baseFiles);
  const head = extractFacts(headFiles);
  return evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head).findings;
}

function expectedConstraint(table, kind, name, canDefer = true) {
  const remedy = canDefer ? "Clean the rows first, or use NOT VALID and validate later." : "Clean the rows first.";
  return [constraintRule, "warn", "sql.constraint_on_existing_rows",
    `Adding ${kind} '${name}' to table '${table}' can fail on existing rows. ${remedy}`];
}

function constraintRows(result) {
  return result.filter(f => f.ruleId === constraintRule)
    .map(f => [f.ruleId, f.level, f.event.type, f.event.message]);
}

for (const [label, sql, kind, name, canDefer, table = "t", base = initial] of [
  ["CHECK in a multi-action ALTER", "ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'x' OR b IS NOT NULL), ADD COLUMN b timestamptz;", "CHECK", "c", true],
  ["FOREIGN KEY on an old column", "ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u;", "FOREIGN KEY", "f", true],
  ["UNIQUE constraint on an old column", "ALTER TABLE t ADD CONSTRAINT q UNIQUE (a);", "UNIQUE", "q", false],
  ["UNIQUE expression index on an old column", "CREATE UNIQUE INDEX i ON t (lower(a));", "UNIQUE INDEX", "i", false],
  ["inline FOREIGN KEY with a non-null default", "ALTER TABLE t ADD COLUMN x int DEFAULT 5 CONSTRAINT x_fk REFERENCES u;", "FOREIGN KEY", "x_fk", true],
  ["unnamed inline FOREIGN KEY with a non-null default", "ALTER TABLE t ADD COLUMN x int DEFAULT 5 REFERENCES u;", "FOREIGN KEY", "x", true],
  ["UNIQUE expression that produces a value on a NULL column", "ALTER TABLE t ADD COLUMN x int; CREATE UNIQUE INDEX i ON t (coalesce(x, 0));", "UNIQUE INDEX", "i", false],
  ["CHECK containing the text NOT VALID", "ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'NOT VALID');", "CHECK", "c", true],
  ["CHECK containing the text WITH NOCHECK", "ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'WITH NOCHECK');", "CHECK", "c", true],
  ["UNIQUE with NULLS NOT DISTINCT", "ALTER TABLE t ADD COLUMN x int, ADD CONSTRAINT q UNIQUE NULLS NOT DISTINCT (x);", "UNIQUE", "q", false],
  ["UNIQUE on a nullable column after a backfill", "ALTER TABLE t ADD COLUMN x int; UPDATE t SET x = 5; ALTER TABLE t ADD CONSTRAINT q UNIQUE (x);", "UNIQUE", "q", false],
  ["CHECK when a differently qualified table is new", 'CREATE TABLE "audit"."t" (a text); ALTER TABLE "public"."t" ADD CONSTRAINT c CHECK (a <> \'x\');', "CHECK", "c", true, "public.t"],
  ["CHECK dropped only on another table", "ALTER TABLE u DROP CONSTRAINT c; ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'x');", "CHECK", "c", true],
  ["CHECK dropped after it is added", "ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'x'), DROP CONSTRAINT c;", "CHECK", "c", true],
  ["UNIQUE index moved to another table", "DROP INDEX i; CREATE UNIQUE INDEX i ON t (a);", "UNIQUE INDEX", "i", false, "t",
    { path: "migrations/0001_init.sql", content: initial.content + " CREATE UNIQUE INDEX i ON u (id);" }],
]) {
  test(`warns for ${label}`, () => {
    assert.deepEqual(constraintRows(findings([base], [base, added(sql)])),
      [expectedConstraint(table, kind, name, canDefer)]);
  });
}

for (const [label, sql, file] of [
  ["constraints and indexes on a table created here", "CREATE TABLE n (a int); ALTER TABLE n ADD CONSTRAINT c CHECK (a > 0), ADD CONSTRAINT q UNIQUE (a), ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u; CREATE UNIQUE INDEX i ON n (a);"],
  ["constraints on a quoted schema-qualified table created here", 'CREATE TABLE "audit"."new table" (a int); ALTER TABLE "audit" . "new table" ADD CONSTRAINT "new check" CHECK (a > 0);'],
  ["CHECK and FOREIGN KEY with NOT VALID", "ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'x') NOT VALID, ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES u NOT VALID;"],
  ["SQL Server WITH NOCHECK", "ALTER TABLE [dbo].[t] WITH NOCHECK ADD CONSTRAINT [c] CHECK (a <> 'x');"],
  ["constraint replacement in the same ALTER", "ALTER TABLE t DROP CONSTRAINT x, ADD CONSTRAINT x CHECK (a IN ('one', 'two'));"],
  ["constraint replacement in a later ALTER", "ALTER TABLE t DROP CONSTRAINT IF EXISTS x; ALTER TABLE t ADD CONSTRAINT x UNIQUE (a);"],
  ["unique index replacement", "DROP INDEX IF EXISTS i; CREATE UNIQUE INDEX i ON t (a);"],
  ["UNIQUE constraint on a newly added nullable column", "ALTER TABLE t ADD CONSTRAINT q UNIQUE (b), ADD COLUMN b int;"],
  ["UNIQUE index on a newly added nullable column", 'ALTER TABLE t ADD COLUMN "x" int NULL; CREATE UNIQUE INDEX i ON t ("x");'],
  ["UNIQUE lower expression on a newly added nullable column", "ALTER TABLE t ADD COLUMN x text; CREATE UNIQUE INDEX i ON t (lower(x));"],
  ["UNIQUE after an UPDATE of a different column", "ALTER TABLE t ADD COLUMN x int; UPDATE t SET a = 'value'; ALTER TABLE t ADD CONSTRAINT q UNIQUE (x);"],
  ["FOREIGN KEY on a newly added nullable column", "ALTER TABLE t ADD COLUMN x int; ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (x) REFERENCES u;"],
  ["inline FOREIGN KEY on a newly added nullable column", "ALTER TABLE t ADD COLUMN x int REFERENCES u;"],
  ["inline FOREIGN KEY with a NULL default", "ALTER TABLE t ADD COLUMN x int DEFAULT NULL REFERENCES u;"],
  ["Prisma FOREIGN KEY on a newly added nullable column", 'ALTER TABLE "A" ADD COLUMN "x" INTEGER;\n-- AddForeignKey\nALTER TABLE "A" ADD CONSTRAINT "A_x_fkey" FOREIGN KEY ("x") REFERENCES "B"("id");', "prisma/migrations/0002_change/migration.sql"],
  ["UNIQUE USING INDEX", "ALTER TABLE t ADD CONSTRAINT q UNIQUE USING INDEX i;"],
  ["PRIMARY KEY", "ALTER TABLE t ADD CONSTRAINT p PRIMARY KEY (a);"],
  ["DDL inside comments and strings", "-- ALTER TABLE t ADD CONSTRAINT c CHECK (false);\n/* CREATE UNIQUE INDEX i ON t (a); */ SELECT 'ALTER TABLE t ADD CONSTRAINT q UNIQUE (a);';"],
  ["golang-migrate undo file", "ALTER TABLE t ADD CONSTRAINT c CHECK (false);", "migrations/0002_change.down.sql"],
  ["Flyway undo file", "ALTER TABLE t ADD CONSTRAINT c CHECK (false);", "migrations/U2__change.sql"],
  ["goose Down section", "-- +goose Up\nSELECT 1;\n-- +goose Down\nALTER TABLE t ADD CONSTRAINT c CHECK (false);"],
]) {
  test(`stays silent for ${label}`, () => {
    assert.deepEqual(constraintRows(findings([initial], [initial, added(sql, file)])), []);
  });
}

test("reports one warning per table and constraint name", () => {
  const sql = "ALTER TABLE t ADD CONSTRAINT c CHECK (true), ADD CONSTRAINT q UNIQUE (a); ALTER TABLE u ADD CONSTRAINT c CHECK (true);";
  assert.deepEqual(constraintRows(findings([initial], [initial, added(sql)])), [
    expectedConstraint("t", "CHECK", "c"),
    expectedConstraint("t", "UNIQUE", "q", false),
    expectedConstraint("u", "CHECK", "c"),
  ]);
});

const userMigration = { path: "migrations/0001_init.sql", content: 'CREATE TABLE "user" (a int, b int, c int);' };
const rebuild = (copy = 'INSERT INTO "user" (a, b) SELECT a, b FROM "user_old";', columns = "a int, b int") =>
  `ALTER TABLE "user" RENAME TO "user_old"; CREATE TABLE "user" (${columns}); ${copy} DROP TABLE "user_old";`;
const rebuildRows = result => result.map(f => [f.ruleId, f.event.entityId]);

test("rename-first rebuild reports only the removed column", () => {
  assert.deepEqual(rebuildRows(findings([userMigration], [userMigration, added(rebuild())])),
    [["no-db-field-removed", "db.column:user.c"]]);
});

for (const [label, copy] of [
  ["without copying", ""],
  ["with WHERE", 'INSERT INTO "user" (a, b) SELECT a, b FROM "user_old" WHERE a > 0;'],
  ["with LIMIT", 'INSERT INTO "user" (a, b) SELECT a, b FROM "user_old" LIMIT 10;'],
  ["into another table", 'INSERT INTO archive (a, b) SELECT a, b FROM "user_old";'],
  ["from another table", 'INSERT INTO "user" (a, b) SELECT a, b FROM archive;'],
  ["from a filtered subquery", 'INSERT INTO "user" (a, b) SELECT a, b FROM (SELECT a, b FROM "user_old" WHERE a > 0);'],
]) {
  test(`rename-first rebuild ${label} still reports a drop and rename`, () => {
    const sql = rebuild(copy, "a int, b int, c int");
    assert.deepEqual(rebuildRows(findings([userMigration], [userMigration, added(sql)])).sort(), [
      ["sql-no-drop-table", "db.table:user_old"],
      ["sql-no-rename", "db.table:user_old"],
    ]);
  });
}

test("copy before the original name is recreated does not qualify as a rebuild", () => {
  const sql = 'ALTER TABLE "user" RENAME TO "user_old"; INSERT INTO "user" SELECT * FROM "user_old"; CREATE TABLE "user" (a int, b int, c int); DROP TABLE "user_old";';
  assert.deepEqual(rebuildRows(findings([userMigration], [userMigration, added(sql)])).sort(), [
    ["sql-no-drop-table", "db.table:user_old"],
    ["sql-no-rename", "db.table:user_old"],
  ]);
});

test("create-first SQLite rebuild retains its rename warning and removed column finding", () => {
  const sql = 'CREATE TABLE "new_user" (a int, b int); INSERT INTO "new_user" SELECT a, b FROM "user"; DROP TABLE "user"; ALTER TABLE "new_user" RENAME TO "user";';
  assert.deepEqual(rebuildRows(findings([userMigration], [userMigration, added(sql)])),
    [["no-db-field-removed", "db.column:user.c"], ["sql-no-rename", "db.table:user"]]);
});

const goose = "-- +goose Up\nCREATE TABLE t (a int);\n";
const oldGoose = "migrations/20261022140000_v1_0_178.sql";
const newGoose = "migrations/20261022140000_v1_0_179.sql";

for (const [label, from, to, before, after, rule, level] of [
  ["same version and content", oldGoose, newGoose, goose, goose],
  ["same version with CRLF", oldGoose, newGoose, goose, goose.replaceAll("\n", "\r\n")],
  ["different version", oldGoose, "migrations/20261022140001_v1_0_179.sql", goose, goose, "sql-no-migration-edited", "hard"],
  ["different content", oldGoose, newGoose, goose, goose + "-- new content\n", "sql-no-migration-edited", "hard"],
  ["different folder", oldGoose, `db/${newGoose}`, goose, goose, "sql-migrations-moved", "soft"],
  ["missing goose Up marker", oldGoose, newGoose, "SELECT 1;", "SELECT 1;", "sql-no-migration-edited", "hard"],
  ["goose Up with a suffix instead of a marker", oldGoose, newGoose, "-- +goose Up example\nSELECT 1;", "-- +goose Up example\nSELECT 1;", "sql-no-migration-edited", "hard"],
  ["Flyway rename", "migrations/V1__a.sql", "migrations/V1__b.sql", goose, goose, "sql-no-migration-edited", "hard"],
  ["Prisma rename", "prisma/migrations/001_a/migration.sql", "prisma/migrations/001_b/migration.sql", goose, goose, "sql-migrations-moved", "soft"],
]) {
  test(`migration label change with ${label}`, () => {
    assert.deepEqual(findings([added(before, from)], [added(after, to)]).map(f => [f.ruleId, f.level]),
      rule ? [[rule, level]] : []);
  });
}

async function checkCli(t, baseFiles, headFiles) {
  const dir = mkdtempSync(join(process.cwd(), ".arc4-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, "base");
  const head = join(dir, "head");
  for (const [root, files] of [[base, baseFiles], [head, headFiles]]) {
    for (const { path, content } of files) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }

  // Run the actual CLI entry point on a thread so its process.exit stays local.
  const cli = new Worker(new URL("../tools/cli.mjs", import.meta.url), {
    argv: ["check", base, head, "--json"],
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  let stdout = "";
  let stderr = "";
  cli.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  cli.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => {
    cli.on("exit", resolve);
    cli.on("error", reject);
  });
  assert.equal(stderr, "notice: base has no .archtour/, using the built-in recommended rules (a new policy applies after merge)\n");
  const report = JSON.parse(stdout);
  assert.equal(exit, report.exitCode);
  return report;
}

test("CLI warns about CHECK on an existing table", async t => {
  const report = await checkCli(t, [initial], [initial, added("ALTER TABLE t ADD CONSTRAINT c CHECK (a <> 'x');")]);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(constraintRows(report.findings), [expectedConstraint("t", "CHECK", "c")]);
});

test("CLI accepts a complete SQLite rename-first rebuild", async t => {
  const report = await checkCli(t, [userMigration], [userMigration, added(rebuild(undefined, "a int, b int, c int"))]);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.findings, []);
});

test("CLI accepts an unchanged goose migration with a new label", async t => {
  const report = await checkCli(t, [added(goose, oldGoose)], [added(goose, newGoose)]);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.findings, []);
});
