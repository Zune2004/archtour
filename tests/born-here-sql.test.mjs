import { test } from "node:test";
import assert from "node:assert/strict";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFacts } from "../tools/facts.mjs";

const events = (base, head) => {
  const facts = (files) => extractFacts(Object.entries(files).map(([path, content]) => ({ path, content })));
  return diffFacts(facts(base), facts(head)).events ?? diffFacts(facts(base), facts(head));
};
const drops = (base, head) => events(base, head).filter((e) => /^sql\.drop_(table|column)$/.test(e.type)).map((e) => e.entityId);
const old = { "migrations/001_a.sql": "CREATE TABLE users (id INT, bio TEXT);" };

test("a table that a new step creates and a later new step drops or trims holds no data yet", () => {
  assert.deepEqual(drops(old, { ...old,
    "migrations/002_b.sql": 'CREATE TABLE "jobs" (id INT, gap INT); CREATE TABLE public.locks (id INT);',
    "migrations/003_c.sql": 'ALTER TABLE jobs DROP COLUMN gap;',
    "migrations/004_d.sql": "DROP TABLE locks;",
  }), []);
});

test("everything that may hold data is still reported", () => {
  const cases = {
    "a table from before": { "migrations/002_b.sql": "CREATE TABLE jobs (id INT);", "migrations/003_c.sql": "DROP TABLE users;" },
    "a table nobody created here": { "migrations/002_b.sql": "CREATE TABLE jobs (id INT);", "migrations/003_c.sql": "DROP TABLE legacy;" },
    "dropped first, created later": { "migrations/002_b.sql": "DROP TABLE legacy;", "migrations/003_c.sql": "CREATE TABLE legacy (id INT);" },
    "it may exist already": { "migrations/002_b.sql": "CREATE TABLE IF NOT EXISTS legacy (id INT);", "migrations/003_c.sql": "DROP TABLE legacy;" },
    "created only by the undo part": { "migrations/002_b.sql": "-- +goose Up\nSELECT 1;\n-- +goose Down\nCREATE TABLE legacy (id INT);", "migrations/003_c.sql": "DROP TABLE legacy;" },
    "another folder": { "a/migrations/002_b.sql": "CREATE TABLE legacy (id INT);", "b/migrations/003_c.sql": "DROP TABLE legacy;" },
    "an old column": { "migrations/002_b.sql": "CREATE TABLE jobs (id INT);", "migrations/003_c.sql": "ALTER TABLE users DROP COLUMN bio;" },
  };
  for (const [name, files] of Object.entries(cases)) assert.equal(drops(old, { ...old, ...files }).length, 1, name);
});

test("a new table with the name of an old one in base does not hide the old one", () => {
  assert.equal(drops(old, { ...old, "migrations/002_b.sql": "DROP TABLE users;", "migrations/003_c.sql": "CREATE TABLE users (id INT);",
    "migrations/004_d.sql": "DROP TABLE users;" }).includes("db.table:users"), true);
});
