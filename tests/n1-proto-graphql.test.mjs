import test from "node:test";
import assert from "node:assert/strict";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules, getExitCode } from "../tools/rules.mjs";

function runDiff(baseFiles, headFiles) {
  const base = extractFacts(baseFiles);
  const head = extractFacts(headFiles);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diffFacts(base, head), base, head);
  return {
    base,
    head,
    findings,
    pairs: findings.map(f => [f.ruleId, f.event.entityId]),
    exitCode: getExitCode(findings)
  };
}

function protoPair(baseContent, headContent) {
  return runDiff(
    [{ path: "file.proto", content: baseContent }],
    [{ path: "file.proto", content: headContent }]
  );
}

const INV = 'syntax = "proto3";\npackage inventory;\n';

function invMessages(...names) {
  return names.map(name => `message ${name} { string id = 1; }`).join("\n") + "\n";
}

function invService(req, res, opts = {}) {
  const client = opts.clientStreaming ? "stream " : "";
  const server = opts.serverStreaming ? "stream " : "";
  return `${INV}${opts.messages || ""}service Inventory { rpc Get (${client}${req}) returns (${server}${res}); }`;
}

// A. reserved ranges
test("A1: base reserved 1000 to max, head drops reserved and adds field 1001 -> proto-field-number-reused (hard, exit 1)", () => {
  const base = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
}`;
  const head = `syntax = "proto3";
message Event {
  string id = 1;
  string external_id = 1001;
}`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, [["proto-field-number-reused", "proto.field:Event.external_id"]]);
  assert.equal(r.findings[0].level, "hard");
  assert.equal(r.exitCode, 1);
});

test("A2a: head keeps reserved 1000 to max and adds field 1001 -> proto-field-number-reused", () => {
  const base = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
}`;
  const head = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
  string external_id = 1001;
}`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, [["proto-field-number-reused", "proto.field:Event.external_id"]]);
});

test("A2b: head keeps reserved 1000 to max and adds field 5 -> no finding", () => {
  const base = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
}`;
  const head = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
  string note = 5;
}`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, []);
});

test("A3: base field old = 1001, head removes it and adds reserved 1000 to max -> no proto-field-removed", () => {
  const base = `syntax = "proto3";
message Event {
  string id = 1;
  string old = 1001;
}`;
  const head = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to max;
}`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, []);
});

test("A4: reserved 1000 to 536870911 behaves like max and keeps facts small", () => {
  const base = `syntax = "proto3";
message Event {
  string id = 1;
  reserved 1000 to 536870911;
}`;
  const facts = extractFacts([{ path: "file.proto", content: base }]);
  assert.equal(facts.errors.length, 0);
  const msg = facts.entities.find(e => e.id === "proto.message:Event");
  assert.ok(msg.attrs.reservedNumbers.length < 100);
  assert.deepEqual(msg.attrs.reservedNumbers, []);
  assert.deepEqual(msg.attrs.reservedRanges, [[1000, 536870911]]);

  const head = `syntax = "proto3";
message Event {
  string id = 1;
  string external_id = 1001;
}`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, [["proto-field-number-reused", "proto.field:Event.external_id"]]);
});

test("A5: reserved 2, 9 to 11 and reserved \"foo\" stay as today", () => {
  const content = `syntax = "proto3";
message Event {
  reserved 2, 9 to 11;
  reserved "foo";
  string id = 1;
}`;
  const facts = extractFacts([{ path: "file.proto", content }]);
  const msg = facts.entities.find(e => e.id === "proto.message:Event");
  assert.deepEqual(msg.attrs.reservedNumbers, [2, 9, 10, 11]);
  assert.deepEqual(msg.attrs.reservedNames, ["foo"]);
  assert.equal("reservedRanges" in msg.attrs, false);

  const head = `syntax = "proto3";
message Event {
  string id = 1;
  string other = 10;
}`;
  const r = protoPair(content, head);
  assert.deepEqual(r.pairs, [["proto-field-number-reused", "proto.field:Event.other"]]);
});

// B. Same message, different spelling
test("B6: rpc request/response with a leading dot, full name, or reverse direction -> no finding", () => {
  const messages = invMessages("Request", "Response");
  const plain = invService("Request", "Response", { messages });
  const leading = invService(".inventory.Request", ".inventory.Response", { messages });
  const full = invService("inventory.Request", "inventory.Response", { messages });

  assert.deepEqual(protoPair(plain, leading).pairs, []);
  assert.deepEqual(protoPair(plain, full).pairs, []);
  assert.deepEqual(protoPair(leading, plain).pairs, []);
});

test("B7: field type spelled Item, .inventory.Item, inventory.Item or Order.Line -> no finding", () => {
  const item = invMessages("Item");
  const base = `${INV}${item}message Order { Item item = 1; }`;
  const leading = `${INV}${item}message Order { .inventory.Item item = 1; }`;
  const full = `${INV}${item}message Order { inventory.Item item = 1; }`;

  assert.deepEqual(protoPair(base, leading).pairs, []);
  assert.deepEqual(protoPair(base, full).pairs, []);

  const nestedBase = `${INV}message Order { message Line { string id = 1; } Line line = 1; }`;
  const nestedHead = `${INV}message Order { message Line { string id = 1; } Order.Line line = 1; }`;
  assert.deepEqual(protoPair(nestedBase, nestedHead).pairs, []);
});

test("B8: google.protobuf.Empty -> .google.protobuf.Empty (imported, not declared) -> no finding", () => {
  const base = `${INV}import "google/protobuf/empty.proto";\nservice Inventory { rpc Ping (google.protobuf.Empty) returns (google.protobuf.Empty); }`;
  const head = `${INV}import "google/protobuf/empty.proto";\nservice Inventory { rpc Ping (.google.protobuf.Empty) returns (.google.protobuf.Empty); }`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, []);
});

test("B9a: rpc Get (Request) -> rpc Get (OtherRequest) -> proto-rpc-signature-changed", () => {
  const messages = invMessages("Request", "OtherRequest", "Response");
  const r = protoPair(
    invService("Request", "Response", { messages }),
    invService("OtherRequest", "Response", { messages })
  );
  assert.deepEqual(r.pairs, [["proto-rpc-signature-changed", "proto.service:inventory.Inventory"]]);
});

test("B9b: rpc Get (Request) -> rpc Get (.other.Request) -> proto-rpc-signature-changed", () => {
  const messages = invMessages("Request", "Response");
  const r = protoPair(
    invService("Request", "Response", { messages }),
    invService(".other.Request", "Response", { messages })
  );
  assert.deepEqual(r.pairs, [["proto-rpc-signature-changed", "proto.service:inventory.Inventory"]]);
});

test("B9c: field Item -> .other.Item -> proto-field-type-changed", () => {
  const item = invMessages("Item");
  const base = `${INV}${item}message Order { Item item = 1; }`;
  const head = `${INV}${item}message Order { .other.Item item = 1; }`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, [["proto-field-type-changed", "proto.field:inventory.Order.item"]]);
});

test("B9d: rpc streaming change -> proto-rpc-signature-changed", () => {
  const messages = invMessages("Request", "Response");
  const r = protoPair(
    invService("Request", "Response", { messages }),
    invService("Request", "Response", { messages, clientStreaming: true })
  );
  assert.deepEqual(r.pairs, [["proto-rpc-signature-changed", "proto.service:inventory.Inventory"]]);
});

test("B9e: field int32 -> string -> proto-field-type-changed", () => {
  const r = protoPair(
    `${INV}message M { int32 count = 1; }`,
    `${INV}message M { string count = 1; }`
  );
  assert.deepEqual(r.pairs, [["proto-field-type-changed", "proto.field:inventory.M.count"]]);
});

test("B10: nested Order.Item shadows top-level Item, so Item -> .inventory.Item is a type change", () => {
  const base = `${INV}message Order { message Item { string id = 1; } Item x = 1; }
message Item { string id = 1; }`;
  const head = `${INV}message Order { message Item { string id = 1; } .inventory.Item x = 1; }
message Item { string id = 1; }`;
  const r = protoPair(base, head);
  assert.deepEqual(r.pairs, [["proto-field-type-changed", "proto.field:inventory.Order.x"]]);
});

// --changed-from reads only changed files, so the message is often declared in a file that is not compared.
test("B11: the type is declared in a file outside the comparison", () => {
  assert.deepEqual(protoPair(invService("Request", "Response"), invService(".inventory.Request", "inventory.Response")).pairs, []);
  const field = type => `${INV}message Order { ${type} item = 1; }`;
  assert.deepEqual(protoPair(field("Item"), field(".inventory.Item")).pairs, []);
  assert.deepEqual(protoPair(field("map<string, Item>"), field("map<string, inventory.Item>")).pairs, []);
  const changed = [["proto-field-type-changed", "proto.field:inventory.Order.item"]];
  assert.deepEqual(protoPair(field("Item"), field(".other.Item")).pairs, changed);
  assert.deepEqual(protoPair(field("Item"), field("Thing")).pairs, changed);
  assert.deepEqual(protoPair(field("map<string, Item>"), field("map<int32, Item>")).pairs, changed);
  assert.deepEqual(protoPair(field("Item"), field("string")).pairs, changed);
});

// C. Moved GraphQL schemas
const PRODUCTS = "type Query { products: [String!]! }";
const VIEWER = "type Query { viewer: String }";

test("C11: two schemas moved unchanged -> no gql-breaking finding", () => {
  const r = runDiff(
    [
      { path: "catalog/graphql/schema.graphql", content: PRODUCTS },
      { path: "accounts/graphql/schema.graphql", content: VIEWER }
    ],
    [
      { path: "catalog/api/schema.graphql", content: PRODUCTS },
      { path: "accounts/api/schema.graphql", content: VIEWER }
    ]
  );
  assert.deepEqual(r.pairs, []);
});

test("C12: moved schema with viewer removed -> exactly one gql-breaking for Query.viewer", () => {
  const r = runDiff(
    [
      { path: "catalog/graphql/schema.graphql", content: PRODUCTS },
      { path: "accounts/graphql/schema.graphql", content: VIEWER }
    ],
    [
      { path: "catalog/api/schema.graphql", content: PRODUCTS },
      { path: "accounts/api/schema.graphql", content: "type Query { other: String }" }
    ]
  );
  assert.deepEqual(r.pairs, [["gql-breaking", "gql.field:Query.viewer"]]);
});

test("C13: accounts deleted while only catalog moves -> Query.viewer reported, nothing about products", () => {
  const r = runDiff(
    [
      { path: "catalog/graphql/schema.graphql", content: PRODUCTS },
      { path: "accounts/graphql/schema.graphql", content: VIEWER }
    ],
    [{ path: "catalog/api/schema.graphql", content: PRODUCTS }]
  );
  assert.deepEqual(r.pairs, [["gql-breaking", "gql.field:Query.viewer"]]);
});

test("C14: one schema split over two new folders uses the merge path and passes", () => {
  const r = runDiff(
    [{ path: "schema/schema.graphql", content: "type Query { ok: String }\ntype Item { id: ID! }" }],
    [
      { path: "a/schema.graphql", content: "type Query { ok: String }" },
      { path: "b/schema.graphql", content: "type Item { id: ID! }" }
    ]
  );
  assert.deepEqual(r.pairs, []);
});

test("C15: three schemas all moved, listed in a different order -> no finding", () => {
  const a = "type Query { products: [String!]! }";
  const b = "type Query { viewer: String }";
  const c = "type Query { orders: [String!]! }";
  const r = runDiff(
    [
      { path: "a/graphql/schema.graphql", content: a },
      { path: "b/graphql/schema.graphql", content: b },
      { path: "c/graphql/schema.graphql", content: c }
    ],
    [
      { path: "c/api/schema.graphql", content: c },
      { path: "a/api/schema.graphql", content: a },
      { path: "b/api/schema.graphql", content: b }
    ]
  );
  assert.deepEqual(r.pairs, []);
});

test("C16: two services declare the same type -> the finding names the file that changed", () => {
  const full = "type Query { users(limit: Int): [String!]! name: String }";
  for (const [changed, other] of [["a", "b"], ["b", "a"]]) {
    const files = content => [
      { path: `${changed}/schema.graphql`, content },
      { path: `${other}/schema.graphql`, content: full }
    ].sort((x, y) => x.path.localeCompare(y.path));
    for (const [head, target] of [
      ["type Query { users: [String!]! name: String }", "gql.arg:Query.users.limit"],
      ["type Query { users(limit: Int): [String!]! }", "gql.field:Query.name"]
    ]) {
      const r = runDiff(files(full), files(head));
      assert.deepEqual(r.findings.map(f => [f.event.entityId, f.event.source.file]), [[target, `${changed}/schema.graphql`]]);
    }
  }
});
