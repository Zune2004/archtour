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
    exitCode: getExitCode(findings),
    head
  };
}

function assertCase(v1, v2, rows, exitCode) {
  const result = runCase(v1, v2);
  assert.deepEqual(result.rows, rows);
  assert.equal(result.exitCode, exitCode);
  return result;
}

const V1_USERS = "CREATE TABLE users (id integer PRIMARY KEY, email text);\n";

test("A1. MySQL # note before ALTER TABLE DROP COLUMN reports the drop on the ALTER line", () => {
  assertCase(
    V1_USERS,
    "# note\nALTER TABLE users DROP COLUMN email;\n",
    [["sql-no-drop-column", "db.column:users.email", 2]],
    2
  );
});

test("A2. # comment after a statement ignores the apostrophe and the next DROP is reported", () => {
  assertCase(
    "CREATE TABLE a (id integer PRIMARY KEY);\nCREATE TABLE b (id integer PRIMARY KEY);\n",
    "DROP TABLE a; # it's gone\nDROP TABLE b;\n",
    [
      ["sql-no-drop-table", "db.table:a", 1],
      ["sql-no-drop-table", "db.table:b", 2]
    ],
    2
  );
});

test("A3. # comment inside CREATE TABLE keeps the table columns and the later DROP is reported", () => {
  const result = assertCase(
    V1_USERS,
    "CREATE TABLE accounts (\n  id INT, # user's key\n  name TEXT\n);\nDROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 5]],
    2
  );
  const columns = result.head.entities
    .filter(e => e.kind === "db.column" && e.attrs?.table === "accounts")
    .map(e => e.attrs.name);
  assert.deepEqual(columns, ["id", "name"]);
});

test("A4. File with only a # DROP TABLE comment has no finding and no removal", () => {
  const result = assertCase(
    V1_USERS,
    "# DROP TABLE users;\n",
    [],
    0
  );
  assert.ok(result.head.entities.some(e => e.id === "db.table:users"));
});

test("A5a. PostgreSQL #>> operator in UPDATE line does not hide the following DROP", () => {
  assertCase(
    "CREATE TABLE t (id integer PRIMARY KEY, v text);\nCREATE TABLE users (id integer PRIMARY KEY);\n",
    "UPDATE t SET v = data #>> '{a}' WHERE id = 1;\nDROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 2]],
    2
  );
});

test("A5b. PostgreSQL #>> operator at the start of a line does not hide the following DROP", () => {
  assertCase(
    "CREATE TABLE t (id integer PRIMARY KEY, v text);\nCREATE TABLE users (id integer PRIMARY KEY);\n",
    "UPDATE t\nSET v = data\n#>> '{a}'\nWHERE id = 1;\nDROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 5]],
    2
  );
});

test("A6. SELECT 5 # 3; DROP TABLE users; on one line is not treated as a comment", () => {
  assertCase(
    V1_USERS,
    "SELECT 5 # 3; DROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 1]],
    2
  );
});

test("A7. # inside string literals does not start a comment", () => {
  assertCase(
    "CREATE TABLE t (c text);\n" + V1_USERS,
    "INSERT INTO t (c) VALUES ('#fff'), ('# x');\nDROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 2]],
    2
  );
});

test("A8. CRLF line endings keep line numbers right after a # comment", () => {
  assertCase(
    V1_USERS,
    "# note\r\nALTER TABLE users DROP COLUMN email;\r\n",
    [["sql-no-drop-column", "db.column:users.email", 2]],
    2
  );
});

test("A9. CRLF after a statement-attached # comment keeps the next DROP line", () => {
  assertCase(
    "CREATE TABLE a (id integer PRIMARY KEY);\nCREATE TABLE b (id integer PRIMARY KEY);\n",
    "DROP TABLE a; # it's gone\r\nDROP TABLE b;\r\n",
    [
      ["sql-no-drop-table", "db.table:a", 1],
      ["sql-no-drop-table", "db.table:b", 2]
    ],
    2
  );
});

test("A10. # inside quoted names and dollar quotes is not a comment", () => {
  const result = assertCase(
    "CREATE TABLE q (id integer PRIMARY KEY);\nCREATE TABLE users (id integer PRIMARY KEY);\n",
    "CREATE TABLE q2 (\"#note\" INT, `#bk` TEXT);\nINSERT INTO q (id) VALUES ($tag$\n# note\nDROP TABLE q;\n$tag$);\nDROP TABLE users;\n",
    [["sql-no-drop-table", "db.table:users", 6]],
    2
  );
  const columns = result.head.entities
    .filter(e => e.kind === "db.column" && e.attrs?.table === "q2")
    .map(e => e.attrs.name);
  assert.deepEqual(columns, ["#note", "#bk"]);
});

const V1_USERS_BIO = "CREATE TABLE users (id integer PRIMARY KEY, bio text);\n";

test("B1. RENAME COLUMN bio to about keeps sql-no-rename and reports no removal", () => {
  assertCase(
    V1_USERS_BIO,
    "ALTER TABLE users RENAME COLUMN bio TO about;\n",
    [["sql-no-rename", "db.column:users.about", 1]],
    0
  );
});

test("B2. Rename bio to about then DROP COLUMN about still reports the drop", () => {
  assertCase(
    V1_USERS_BIO,
    "ALTER TABLE users RENAME COLUMN bio TO about;\nALTER TABLE users DROP COLUMN about;\n",
    [
      ["sql-no-rename", "db.column:users.about", 1],
      ["sql-no-drop-column", "db.column:users.about", 2]
    ],
    2
  );
});

test("B3. DROP COLUMN bio next to a rename of another column still reports the dropped bio", () => {
  assertCase(
    "CREATE TABLE users (id integer PRIMARY KEY, bio text, name text);\n",
    "ALTER TABLE users RENAME COLUMN name TO full_name;\nALTER TABLE users DROP COLUMN bio;\n",
    [
      ["sql-no-rename", "db.column:users.full_name", 1],
      ["sql-no-drop-column", "db.column:users.bio", 2]
    ],
    2
  );
});

test("B4. Renamed column in one table and dropped same-named column in another table reports the drop", () => {
  assertCase(
    "CREATE TABLE users (id integer PRIMARY KEY, bio text);\nCREATE TABLE accounts (id integer PRIMARY KEY, bio text);\n",
    "ALTER TABLE users RENAME COLUMN bio TO about;\nALTER TABLE accounts DROP COLUMN bio;\n",
    [
      ["sql-no-rename", "db.column:users.about", 1],
      ["sql-no-drop-column", "db.column:accounts.bio", 2]
    ],
    2
  );
});

test("B5. Rename chain bio -> b1 -> about reports no removal", () => {
  assertCase(
    V1_USERS_BIO,
    "ALTER TABLE users RENAME COLUMN bio TO b1;\nALTER TABLE users RENAME COLUMN b1 TO about;\n",
    [
      ["sql-no-rename", "db.column:users.b1", 1],
      ["sql-no-rename", "db.column:users.about", 2]
    ],
    0
  );
});

test("B6a. Rename column then rename table keeps table warning and reports no column removal", () => {
  assertCase(
    V1_USERS_BIO,
    "ALTER TABLE users RENAME COLUMN bio TO about;\nALTER TABLE users RENAME TO accounts;\n",
    [
      ["sql-no-rename", "db.column:users.about", 1],
      ["sql-no-rename", "db.table:accounts", 2]
    ],
    0
  );
});

test("B6b. Rename table then rename column keeps table warning and reports no column removal", () => {
  assertCase(
    V1_USERS_BIO,
    "ALTER TABLE users RENAME TO accounts;\nALTER TABLE accounts RENAME COLUMN bio TO about;\n",
    [
      ["sql-no-rename", "db.table:accounts", 1],
      ["sql-no-rename", "db.column:accounts.about", 2]
    ],
    0
  );
});
