import test from "node:test";
import assert from "node:assert/strict";
import { splitSqlStatements, parseSqlFacts } from "../tools/facts-sql.mjs";

for (const [format, newline] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`psql commands leave the next DROP visible (${format})`, () => {
    for (const command of [
      "\\set ON_ERROR_STOP on", "\\connect app", "\\i other.sql", "\\ir other.sql",
      "\\include other.sql", "\\echo x"
    ]) {
      const script = [command, "DROP TABLE users;"].join(newline);
      assert.deepEqual(splitSqlStatements(script), [{ text: "DROP TABLE users", line: 2 }], command);
    }
  });

  test("psql-hidden DROP produces a migration event (" + format + ")", () => {
    const file = "migrations/001.sql";
    const script = ["\\set ON_ERROR_STOP on", "DROP TABLE users;", ""].join(newline);
    const sources = [];
    const errors = [];
    parseSqlFacts(file, script, id => id, [], [], sources, errors);
    assert.deepEqual(errors, []);
    assert.deepEqual(sources[0].events, [{
      type: "sql.drop_table", entityId: "db.table:users", kind: "db.table", before: "users",
      source: { file, line: 2 }, message: "Table 'users' was dropped"
    }]);
  });

  test(`psql query send commands and inline SQL separator (${format})`, () => {
    for (const command of ["g", "gx", "gexec", "gset", "crosstabview"]) {
      const script = ["DROP TABLE users", `\\${command} x`, "DROP TABLE accounts;"].join(newline);
      assert.deepEqual(splitSqlStatements(script), [
        { text: "DROP TABLE users", line: 1 }, { text: "DROP TABLE accounts", line: 3 }
      ], command);
    }
    assert.deepEqual(splitSqlStatements(String.raw`\echo 'quoted \\ text' \\ DROP TABLE users;`), [
      { text: "DROP TABLE users", line: 1 }
    ]);
  });

  test(`psql COPY data and quoted or commented backslashes (${format})`, () => {
    const literal = "SELECT 'C:\\temp', E'\\\\', $$\\g$$";
    for (const copy of ["COPY users FROM stdin;", "COPY users FROM stdin \\g", "\\copy users FROM stdin"]) {
      const script = [
        copy, "\\N", "DROP TABLE inside_data;", "\\.", literal + "; -- \\g",
        "/* \\g */ DROP TABLE users;"
      ].join(newline);
      const expected = [{ text: literal, line: 5 }, { text: "DROP TABLE users", line: 6 }];
      if (!copy.startsWith("\\")) expected.unshift({ text: "COPY users FROM stdin", line: 1 });
      assert.deepEqual(splitSqlStatements(script), expected, copy);
    }
  });
}
