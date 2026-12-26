import test from "node:test";
import assert from "node:assert/strict";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { evaluateRules } from "../tools/rules.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";

const base = { "migrations/0001_init.sql": "CREATE TABLE t (id int, a int); CREATE TABLE u (id int); CREATE TABLE public.old (id int);" };
const facts = files => extractFacts(Object.entries(files).map(([path, content]) => ({ path, content })));
// Each argument is one new migration file, in order.
function ids(rule, ...migrations) {
  const before = facts(base);
  const after = facts({ ...base, ...Object.fromEntries(migrations.map((sql, i) => [`migrations/000${i + 2}_step.sql`, sql])) });
  assert.deepEqual(after.parseErrors, []);
  return evaluateRules(RECOMMENDED_RULES, diffFacts(before, after), before, after).findings.filter(f => f.ruleId === rule).map(f => f.event.message);
}
const constraint = (...m) => ids("sql-constraint-on-existing-rows", ...m);
const update = (...m) => ids("sql-update-without-where", ...m);
const unique = name => `ALTER TABLE ${name} ADD CONSTRAINT q UNIQUE (id);`;

test("a table created by an earlier new migration has no old rows", () => {
  for (const later of [unique("n"), "ALTER TABLE n ADD CONSTRAINT c CHECK (id > 0);", "ALTER TABLE n ADD FOREIGN KEY (id) REFERENCES u;", "CREATE UNIQUE INDEX i ON n (id);"])
    assert.deepEqual(constraint("CREATE TABLE n (id int);", later), [], later);
  assert.deepEqual(constraint('CREATE TABLE "App"."N" (id int);', unique("app.n")), []);
  assert.deepEqual(constraint("CREATE TABLE n (id int);", "ALTER TABLE n RENAME TO m;", unique("m")), []);
  assert.deepEqual(constraint("DROP TABLE t;", "CREATE TABLE t (id int);", unique("t")), []);
});

test("an existing table, or a new one that holds copied rows, keeps the warning", () => {
  const rebuild = "CREATE TABLE __new_t (id int, a int); INSERT INTO __new_t (id, a) SELECT id, a FROM t; DROP TABLE t; ALTER TABLE __new_t RENAME TO t;";
  for (const steps of [
    [unique("t")],
    ["CREATE TABLE IF NOT EXISTS t (id int);", unique("t")],
    ["CREATE TABLE IF NOT EXISTS public.old (id int);", unique("public.old")],
    [rebuild + " CREATE UNIQUE INDEX i ON t (a);"],
    [rebuild, "CREATE UNIQUE INDEX i ON t (a);"],
    ["CREATE TABLE n (id int); INSERT INTO n SELECT id FROM t;", unique("n")],
    ["CREATE TABLE n AS SELECT id FROM t;", unique("n")]
  ]) assert.equal(constraint(...steps).length, 1, steps.join(" | "));
});

test("ADD COLUMN with one default for all rows and UNIQUE cannot work on two rows", () => {
  assert.deepEqual(constraint("ALTER TABLE t ADD COLUMN x int DEFAULT 5 UNIQUE;"),
    ["Adding UNIQUE 'x' to table 't' gives every existing row the same default value, so the constraint fails if the table has two or more rows."]);
  for (const column of ["x int UNIQUE", "x int DEFAULT NULL UNIQUE", "x uuid DEFAULT gen_random_uuid() UNIQUE", "x uuid DEFAULT uuid_generate_v4() UNIQUE",
    "x int DEFAULT nextval('s') UNIQUE", "x serial UNIQUE", "x int GENERATED ALWAYS AS IDENTITY UNIQUE"])
    assert.deepEqual(constraint(`ALTER TABLE t ADD COLUMN ${column};`), [], column);
});

test("UPDATE without WHERE on an existing table warns", () => {
  for (const sql of ["UPDATE t SET a = 0;", "UPDATE t SET a = (SELECT max(id) FROM u WHERE u.id > 1);", "ALTER TABLE t ADD COLUMN x int; UPDATE t SET x = 1, a = 0;",
    "WITH q AS (SELECT 1) UPDATE t SET a = 0;"])
    assert.deepEqual(update(sql), ["All rows of table 't' can be overwritten (UPDATE without WHERE)"], sql);
});

test("UPDATE with a WHERE, a backfill and lookalikes stay quiet", () => {
  for (const steps of [
    ["UPDATE t SET a = 0 WHERE a IS NULL;"], ["UPDATE t SET a = u.id FROM u WHERE u.id = t.id;"],
    ["ALTER TABLE t ADD COLUMN x int; UPDATE t SET x = a;"], ["ALTER TABLE t ADD COLUMN x int;", "UPDATE t SET x = a;"],
    ["CREATE TABLE n (id int); UPDATE n SET id = 1;"], ["INSERT INTO t VALUES (1, 2) ON CONFLICT (id) DO UPDATE SET a = 3;"],
    ["INSERT INTO t VALUES (1, 2) ON DUPLICATE KEY UPDATE a = 3;"], ["SELECT * FROM t FOR UPDATE;"], ["-- UPDATE t SET a = 0;\nSELECT 'UPDATE t SET a = 0';"],
    ["CREATE FUNCTION f() RETURNS void AS $$ BEGIN UPDATE t SET a = 0; END $$ LANGUAGE plpgsql;"],
    ["CREATE TRIGGER g AFTER UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();"], ["WITH q AS (UPDATE t SET a = 0 WHERE a = 1 RETURNING id) SELECT * FROM q;"]
  ]) assert.deepEqual(update(...steps), [], steps.join(" | "));
});

test("2 MB of spaces and 200,000 nested parentheses finish quickly", { timeout: 20_000 }, () => {
  const start = performance.now();
  constraint(`ALTER TABLE t ADD CONSTRAINT c${" ".repeat(2 * 1024 * 1024)}CHECK (a > 0);`);
  update(`UPDATE t SET a = ${"(".repeat(200_000)}1${")".repeat(200_000)};`);
  assert.ok(performance.now() - start < 10_000);
});
