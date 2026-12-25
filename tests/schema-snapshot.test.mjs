import { test } from "node:test";
import assert from "node:assert/strict";
import { diffFacts } from "../tools/facts-diff.mjs";
import { extractFacts } from "../tools/facts.mjs";

const events = (base, head) => {
  const facts = (files) => extractFacts(Object.entries(files).map(([path, content]) => ({ path, content })));
  return diffFacts(facts(base), facts(head)).events ?? diffFacts(facts(base), facts(head));
};
const edited = (base, head) => events(base, head).filter((e) => e.type === "sql.migration_edited");
const table = "CREATE TABLE memo (id INT PRIMARY KEY, body TEXT);";
const grown = "CREATE TABLE memo (id INT PRIMARY KEY, body TEXT, pinned INT);";

test("LATEST.sql beside the steps shows the present schema: changing or deleting it rewrites no history", () => {
  for (const path of ["store/migration/sqlite/LATEST.sql", "db/migrations/latest.sql", "store/migration/d1/LATEST.sql"]) {
    assert.deepEqual(edited({ [path]: table }, { [path]: grown }), [], path);
    assert.deepEqual(edited({ [path]: table }, {}), [], path);
  }
});

test("a step file stays a step, whatever stands beside it or whatever it is called", () => {
  for (const path of ["store/migration/sqlite/0.31/00__latest.sql", "migrations/0001_latest.sql", "migrations/2024_latest/latest.sql", "migrations/v2/latest.sql",
    "migrations/schema.sql", "migrations/latest_prices.sql"]) {
    assert.equal(edited({ [path]: table }, { [path]: grown }).length, 1, path);
    assert.equal(edited({ [path]: table }, {}).length, 1, path);
  }
});

test("a drop added to LATEST.sql is still reported", () => {
  const path = "store/migration/sqlite/LATEST.sql";
  const types = events({ [path]: table }, { [path]: `${table}\nDROP TABLE old_memo;` }).map((e) => e.type);
  assert.ok(types.includes("sql.drop_table"), types.join());
});
