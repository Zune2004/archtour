import test from "node:test";
import assert from "node:assert/strict";
import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules, getExitCode } from "../tools/rules.mjs";

function runCase(v1, v2) {
  const base = extractFacts([{ path: "migrations/V1__init.sql", content: v1 }]);
  const head = extractFacts([
    { path: "migrations/V1__init.sql", content: v1 },
    { path: "migrations/V2__change.sql", content: v2 }
  ]);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head);
  return {
    rows: findings.map(f => [f.ruleId, f.event.entityId, f.source.line]),
    exitCode: getExitCode(findings)
  };
}

function assertCase(v1, v2, rows, exitCode) {
  const result = runCase(v1, v2);
  assert.deepEqual(result.rows, rows);
  assert.equal(result.exitCode, exitCode);
}

const V1_ORDERS = "CREATE TABLE orders (id integer PRIMARY KEY);\n";
const V1_EVENTS = "CREATE TABLE events (id integer PRIMARY KEY);\n";
const V1_EVENTS_ARCHIVE =
  "CREATE TABLE events (id integer PRIMARY KEY);\nCREATE TABLE event_archive (id integer PRIMARY KEY);\n";

// A. Conditional create hides a drop
test("A1. CREATE TABLE IF NOT EXISTS orders then DROP TABLE orders -> sql-no-drop-table line 2", () => {
  assertCase(
    V1_ORDERS,
    "CREATE TABLE IF NOT EXISTS orders (id integer PRIMARY KEY);\nDROP TABLE orders;\n",
    [["sql-no-drop-table", "db.table:orders", 2]],
    2
  );
});

test("A2. CREATE TABLE IF NOT EXISTS scratch then DROP scratch -> no finding", () => {
  assertCase(
    V1_ORDERS,
    "CREATE TABLE IF NOT EXISTS scratch (id integer PRIMARY KEY);\nDROP TABLE scratch;\n",
    [],
    0
  );
});

test("A3. DROP orders, CREATE IF NOT EXISTS orders, DROP orders -> one finding for the first drop", () => {
  assertCase(
    V1_ORDERS,
    "DROP TABLE orders;\nCREATE TABLE IF NOT EXISTS orders (id integer PRIMARY KEY);\nDROP TABLE orders;\n",
    [["sql-no-drop-table", "db.table:orders", 1]],
    2
  );
});

// B. A swap with an empty table hides the drop
test("B4. Empty rebuild: create new_events, drop events, rename -> drop line 2 plus rename line 3", () => {
  assertCase(
    V1_EVENTS,
    "CREATE TABLE new_events (id integer PRIMARY KEY);\nDROP TABLE events;\nALTER TABLE new_events RENAME TO events;\n",
    [
      ["sql-no-drop-table", "db.table:events", 2],
      ["sql-no-rename", "db.table:events", 3]
    ],
    2
  );
});

test("B5a. Normal rebuild with INSERT ... SELECT -> no drop finding", () => {
  assertCase(
    V1_EVENTS,
    "CREATE TABLE new_events (id integer PRIMARY KEY);\nINSERT INTO new_events (id) SELECT id FROM events;\nDROP TABLE events;\nALTER TABLE new_events RENAME TO events;\n",
    [["sql-no-rename", "db.table:events", 4]],
    0
  );
});

test("B5b. Normal rebuild with double-quoted names -> no drop finding", () => {
  assertCase(
    V1_EVENTS,
    'CREATE TABLE "new_events" ("id" integer PRIMARY KEY);\nINSERT INTO "new_events" ("id") SELECT "id" FROM "events";\nDROP TABLE "events";\nALTER TABLE "new_events" RENAME TO "events";\n',
    [["sql-no-rename", "db.table:events", 4]],
    0
  );
});

test("B5c. Normal rebuild with backtick names -> no drop finding", () => {
  assertCase(
    V1_EVENTS,
    "CREATE TABLE `new_events` (`id` integer PRIMARY KEY);\nINSERT INTO `new_events` (`id`) SELECT `id` FROM `events`;\nDROP TABLE `events`;\nALTER TABLE `new_events` RENAME TO `events`;\n",
    [["sql-no-rename", "db.table:events", 4]],
    0
  );
});

test("B5d. Normal rebuild after PRAGMA foreign_keys=OFF -> no drop finding", () => {
  assertCase(
    V1_EVENTS,
    "PRAGMA foreign_keys=OFF;\nCREATE TABLE new_events (id integer PRIMARY KEY);\nINSERT INTO new_events (id) SELECT id FROM events;\nDROP TABLE events;\nALTER TABLE new_events RENAME TO events;\n",
    [["sql-no-rename", "db.table:events", 5]],
    0
  );
});

test("B6. Rebuild filled with CREATE TABLE new_events AS SELECT -> no drop finding", () => {
  assertCase(
    V1_EVENTS,
    "CREATE TABLE new_events AS SELECT * FROM events;\nDROP TABLE events;\nALTER TABLE new_events RENAME TO events;\n",
    [["sql-no-rename", "db.table:events", 3]],
    0
  );
});

test("B7. Renamed table created in V1, V2 only drops and renames -> no drop finding", () => {
  assertCase(
    "CREATE TABLE events (id integer PRIMARY KEY);\nCREATE TABLE new_events (id integer PRIMARY KEY);\n",
    "DROP TABLE events;\nALTER TABLE new_events RENAME TO events;\n",
    [["sql-no-rename", "db.table:events", 2]],
    0
  );
});

// C. DELETE inside a WITH statement
test("C8. WITH CTE DELETE FROM events without WHERE -> sql-no-delete-all at DELETE line 2", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH moved AS (\n  DELETE FROM events RETURNING id\n)\nINSERT INTO event_archive (id) SELECT id FROM moved;\n",
    [["sql-no-delete-all", "db.table:events", 2]],
    2
  );
});

test("C9a. WITH CTE DELETE with its own WHERE -> no finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH moved AS (\n  DELETE FROM events WHERE id < 10 RETURNING id\n)\nINSERT INTO event_archive (id) SELECT id FROM moved;\n",
    [],
    0
  );
});

test("C9b. WITH CTE DELETE with WHERE only outside the CTE parentheses -> finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH moved AS (\n  DELETE FROM events RETURNING id\n)\nINSERT INTO event_archive (id) SELECT id FROM moved WHERE id > 5;\n",
    [["sql-no-delete-all", "db.table:events", 2]],
    2
  );
});

test("C10. WHERE belongs to the CTE, not the DELETE -> finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH old AS (SELECT id FROM events WHERE id < 5) DELETE FROM events;\n",
    [["sql-no-delete-all", "db.table:events", 1]],
    2
  );
});

test("C11a. WITH CTE DELETE with WHERE id IN (SELECT ...) -> no finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH old AS (SELECT id FROM events) DELETE FROM events WHERE id IN (SELECT id FROM old);\n",
    [],
    0
  );
});

test("C11b. WITH CTE DELETE ... USING old WHERE ... -> no finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH old AS (SELECT id FROM events) DELETE FROM events USING old WHERE events.id = old.id;\n",
    [],
    0
  );
});

test("C12a. DELETE FROM inside a string literal in WITH -> no finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "WITH x AS (SELECT 'DELETE FROM events' AS note) INSERT INTO event_archive (id) SELECT 1;\n",
    [],
    0
  );
});

test("C12b. ON DELETE CASCADE in a table definition -> no finding", () => {
  assertCase(
    V1_EVENTS_ARCHIVE,
    "CREATE TABLE child (id integer PRIMARY KEY, event_id integer REFERENCES events(id) ON DELETE CASCADE);\n",
    [],
    0
  );
});
