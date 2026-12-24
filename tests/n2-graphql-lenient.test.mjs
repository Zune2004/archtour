import test from "node:test";
import assert from "node:assert/strict";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules } from "../tools/rules.mjs";

function diffFiles(baseFiles, headFiles) {
  const base = extractFacts(baseFiles);
  const head = extractFacts(headFiles);
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  const pairsOf = level => findings.filter(f => f.level === level).map(f => [f.ruleId, f.event.entityId]);
  return { base, head, diff, findings, hard: pairsOf("hard"), soft: pairsOf("soft") };
}

function file(path, content) {
  return [{ path, content }];
}

// a. undefined federation directive on a type
const A_BASE = `type User @key(fields: "id") {
  id: ID!
  email: String
}
type Query { user: User }`;

test("a1: undefined @key on type: removing email -> one gql-breaking for User.email", () => {
  const head = `type User @key(fields: "id") {
  id: ID!
}
type Query { user: User }`;
  const r = diffFiles(file("schema.graphql", A_BASE), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:User.email"]]);
});

test("a2: undefined @key on type: adding nullable field -> no findings", () => {
  const head = `type User @key(fields: "id") {
  id: ID!
  email: String
  phone: String
}
type Query { user: User }`;
  const r = diffFiles(file("schema.graphql", A_BASE), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, []);
});

test("a3: adding or removing @key/@auth on a type, field or argument -> no findings", () => {
  const plain = `type User {
  id: ID!
  posts(limit: Int): [String]
}
type Query { user: User }`;
  const decorated = `type User @key(fields: "id") @auth {
  id: ID! @auth
  posts(limit: Int @auth): [String] @auth
}
type Query { user: User }`;

  const added = diffFiles(file("schema.graphql", plain), file("schema.graphql", decorated));
  assert.deepEqual(added.hard, []);
  assert.deepEqual(added.soft, []);

  const removed = diffFiles(file("schema.graphql", decorated), file("schema.graphql", plain));
  assert.deepEqual(removed.hard, []);
  assert.deepEqual(removed.soft, []);
});

// b. Federation 2 subgraph: schema extension plus extend type without type Query
const B_BASE = `extend schema @link(url: "https://specs.apollo.dev/federation/v2.3", import: ["@key"])
extend type Query {
  a: Int
  b: Int
}`;

test("b1: federation 2 extend type Query without definition: removing b -> gql-breaking Query.b", () => {
  const head = `extend schema @link(url: "https://specs.apollo.dev/federation/v2.3", import: ["@key"])
extend type Query {
  a: Int
}`;
  const r = diffFiles(file("schema.graphql", B_BASE), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:Query.b"]]);
});

test("b2: federation 2 extend type Query without definition: adding c -> no findings", () => {
  const head = `extend schema @link(url: "https://specs.apollo.dev/federation/v2.3", import: ["@key"])
extend type Query {
  a: Int
  b: Int
  c: Int
}`;
  const r = diffFiles(file("schema.graphql", B_BASE), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, []);
});

test("b3: schema extension next to a schema definition stays and is checked", () => {
  const base = `schema { query: Query }
extend schema { mutation: Mutation }
type Query { a: Int }
type Mutation { b: Int c: Int }`;
  const head = `schema { query: Query }
extend schema { mutation: Mutation }
type Query { a: Int }
type Mutation { b: Int }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.equal(r.head.parseErrors.length, 0);
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:Mutation.c"]]);
});

// c. undeclared scalar DateTime
test("c1: undeclared DateTime: removing b -> gql-breaking Query.b, no parse error", () => {
  const base = `type Query { a: DateTime b: Int }`;
  const head = `type Query { a: DateTime }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:Query.b"]]);
});

test("c2: undeclared DateTime: adding scalar DateTime in head -> no findings", () => {
  const base = `type Query { a: DateTime b: Int }`;
  const head = `scalar DateTime
type Query { a: DateTime b: Int }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, []);
});

test("c3: undeclared DateTime: DateTime -> String on field a -> gql-breaking Query.a", () => {
  const base = `type Query { a: DateTime b: Int }`;
  const head = `type Query { a: String b: Int }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:Query.a"]]);
});

test("c4: a type that was a placeholder in base and is defined as an object in head -> no gql-breaking", () => {
  const base = `type Query { a: Node }`;
  const head = `type Node { id: ID }
type Query { a: Node }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.equal(r.base._graphqlSchemas[0].unknownTypes.join(","), "Node");
  assert.equal(r.head._graphqlSchemas[0].unknownTypes.length, 0);
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, []);
});

// d. typos and deleted types still used
test("d1: head adds field x: Usr -> soft parse-error-head with message Unknown type Usr", () => {
  const base = `type Query { a: Int }`;
  const head = `type Query { a: Int x: Usr }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["parse-error-head", "file:schema.graphql"]]);
  assert.equal(r.findings[0].event.type, "parse.error_head");
  assert.equal(r.findings[0].event.message, 'Unknown type "Usr"');
});

test("d2: head deletes type User but still uses it -> soft parse-error-head, no gql-breaking", () => {
  const base = `type User { id: ID }
type Query { user: User }`;
  const head = `type Query { user: User }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["parse-error-head", "file:schema.graphql"]]);
  assert.equal(r.findings[0].event.message, 'Unknown type "User"');
});

test("d3: new folder whose head has an unknown type -> soft parse-error-new-file", () => {
  const r = diffFiles(
    file("base/schema.graphql", `type Query { a: Int }`),
    [
      { path: "base/schema.graphql", content: `type Query { a: Int }` },
      { path: "new/schema.graphql", content: `type Query { x: Usr }` }
    ]
  );
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["parse-error-new-file", "file:new/schema.graphql"]]);
});

// e. unknown interface and unknown union member placeholders
test("e: unknown interface and union member: schema builds, removing a field of A -> gql-breaking", () => {
  const base = `type A implements Node { id: ID! name: String }
union U = A | B
type Query { a: A u: U }`;
  const head = `type A implements Node { id: ID! }
union U = A | B
type Query { a: A u: U }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.equal(r.head.parseErrors.length, 0);
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["gql-breaking", "gql.field:A.name"]]);
});

test("e2: dropping an interface or a union member whose type is declared elsewhere -> gql-breaking", () => {
  const base = `type A implements Node { id: ID! }
type C { id: ID }
union U = B | C
type Query { a: A u: U }`;
  const head = `type A { id: ID! }
type C { id: ID }
union U = C
type Query { a: A u: U }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.soft.map(p => p[1]).sort(), ["gql.implements:A.Node", "gql.union:U.B"]);
});

// f. duplicate type definitions and syntax errors are still parse errors
test("f1: two type Query in one file -> parse-error-head", () => {
  const base = `type Query { a: Int }`;
  const head = `type Query { a: Int }
type Query { b: Int }`;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["parse-error-head", "file:schema.graphql"]]);
});

test("f2: syntax error in head -> parse-error-head", () => {
  const base = `type Query { a: Int }`;
  const head = `type Query { a: `;
  const r = diffFiles(file("schema.graphql", base), file("schema.graphql", head));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, [["parse-error-head", "file:schema.graphql"]]);
});

test("f3: same duplicate type error in base and head -> no soft finding, one parse-error-unchanged warn", () => {
  const dup = `type Query { a: Int }
type Query { b: Int }`;
  const r = diffFiles(file("schema.graphql", dup), file("schema.graphql", dup));
  assert.deepEqual(r.hard, []);
  assert.deepEqual(r.soft, []);
  assert.deepEqual(r.findings.map(f => [f.ruleId, f.event.entityId, f.level]), [
    ["parse-error-unchanged", "file:schema.graphql", "warn"]
  ]);
});

// g. a defined directive is kept; removing its definition while still used does not crash
test("g: a defined @auth directive is kept, and removing its definition while still used -> gql-breaking for the removed directive", () => {
  const defined = `directive @auth on FIELD_DEFINITION
type User { id: ID! @auth }
type Query { user: User }`;
  const withoutUsage = `directive @auth on FIELD_DEFINITION
type User { id: ID! }
type Query { user: User }`;

  const kept = diffFiles(file("schema.graphql", defined), file("schema.graphql", withoutUsage));
  assert.equal(kept.base._graphqlSchemas[0].sdl.includes("directive @auth on FIELD_DEFINITION"), true);
  assert.equal(kept.head._graphqlSchemas[0].sdl.includes("directive @auth on FIELD_DEFINITION"), true);
  assert.deepEqual(kept.hard, []);
  assert.deepEqual(kept.soft, []);

  const removed = diffFiles(file("schema.graphql", defined), file("schema.graphql", `type User { id: ID! @auth }
type Query { user: User }`));
  assert.equal(removed.base.parseErrors.length, 0);
  assert.equal(removed.head.parseErrors.length, 0);
  assert.deepEqual(removed.hard, []);
  assert.deepEqual(removed.soft, [["gql-breaking", "gql.type:auth"]]);
});

// h. extend type Query in two files without a definition
test("h: extend type Query in two files without definition keeps both files' fields with their source and line", () => {
  const facts = extractFacts([
    { path: "schema/a.graphql", content: "extend type Query {\n  a: Int\n}\n" },
    { path: "schema/b.graphql", content: "extend type Query {\n  b: Int\n}\n" }
  ]);
  assert.equal(facts.parseErrors.length, 0);
  assert.equal(facts.errors.length, 0);
  const fieldA = facts.entities.find(e => e.id === "gql.field:Query.a");
  const fieldB = facts.entities.find(e => e.id === "gql.field:Query.b");
  assert.deepEqual(fieldA, {
    kind: "gql.field",
    id: "gql.field:Query.a",
    name: "a",
    source: { file: "schema/a.graphql", line: 2 },
    attrs: { type: "Query", name: "a", returnType: "Int", args: [] }
  });
  assert.deepEqual(fieldB, {
    kind: "gql.field",
    id: "gql.field:Query.b",
    name: "b",
    source: { file: "schema/b.graphql", line: 2 },
    attrs: { type: "Query", name: "b", returnType: "Int", args: [] }
  });
});

// i. an ordinary schema gives byte-identical facts
test("i: an ordinary schema gives the exact same entities as before", () => {
  const schema = `enum Status { ACTIVE INACTIVE }
type User { id: ID! name: String! status: Status! posts: [Post!]! }
type Post { id: ID! title: String! }
type Query { user(id: ID!): User posts(limit: Int): [Post!]! }`;
  const facts = extractFacts([{ path: "schema/schema.graphql", content: schema }]);
  assert.deepEqual(facts.entities, [
    {
      kind: "gql.type",
      id: "gql.type:Status",
      name: "Status",
      source: { file: "schema/schema.graphql", line: 1 },
      attrs: { name: "Status", kind: "ENUM" }
    },
    {
      kind: "gql.type",
      id: "gql.type:User",
      name: "User",
      source: { file: "schema/schema.graphql", line: 2 },
      attrs: { name: "User", kind: "OBJECT" }
    },
    {
      kind: "gql.field",
      id: "gql.field:User.id",
      name: "id",
      source: { file: "schema/schema.graphql", line: 2 },
      attrs: { type: "User", name: "id", returnType: "ID!", args: [] }
    },
    {
      kind: "gql.field",
      id: "gql.field:User.name",
      name: "name",
      source: { file: "schema/schema.graphql", line: 2 },
      attrs: { type: "User", name: "name", returnType: "String!", args: [] }
    },
    {
      kind: "gql.field",
      id: "gql.field:User.status",
      name: "status",
      source: { file: "schema/schema.graphql", line: 2 },
      attrs: { type: "User", name: "status", returnType: "Status!", args: [] }
    },
    {
      kind: "gql.field",
      id: "gql.field:User.posts",
      name: "posts",
      source: { file: "schema/schema.graphql", line: 2 },
      attrs: { type: "User", name: "posts", returnType: "[Post!]!", args: [] }
    },
    {
      kind: "gql.type",
      id: "gql.type:Post",
      name: "Post",
      source: { file: "schema/schema.graphql", line: 3 },
      attrs: { name: "Post", kind: "OBJECT" }
    },
    {
      kind: "gql.field",
      id: "gql.field:Post.id",
      name: "id",
      source: { file: "schema/schema.graphql", line: 3 },
      attrs: { type: "Post", name: "id", returnType: "ID!", args: [] }
    },
    {
      kind: "gql.field",
      id: "gql.field:Post.title",
      name: "title",
      source: { file: "schema/schema.graphql", line: 3 },
      attrs: { type: "Post", name: "title", returnType: "String!", args: [] }
    },
    {
      kind: "gql.type",
      id: "gql.type:Query",
      name: "Query",
      source: { file: "schema/schema.graphql", line: 4 },
      attrs: { name: "Query", kind: "OBJECT" }
    },
    {
      kind: "gql.field",
      id: "gql.field:Query.user",
      name: "user",
      source: { file: "schema/schema.graphql", line: 4 },
      attrs: {
        type: "Query",
        name: "user",
        returnType: "User",
        args: [{ name: "id", type: "ID!", required: true }]
      }
    },
    {
      kind: "gql.field",
      id: "gql.field:Query.posts",
      name: "posts",
      source: { file: "schema/schema.graphql", line: 4 },
      attrs: {
        type: "Query",
        name: "posts",
        returnType: "[Post!]!",
        args: [{ name: "limit", type: "Int", required: false }]
      }
    }
  ]);
});
