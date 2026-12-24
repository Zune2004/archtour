import test from "node:test";
import assert from "node:assert/strict";

import { extractFacts } from "../tools/facts.mjs";
import { diffFacts } from "../tools/facts-diff.mjs";
import { RECOMMENDED_RULES } from "../tools/rules-recommended.mjs";
import { evaluateRules } from "../tools/rules.mjs";

function compare(path, before, after) {
  const base = extractFacts([{ path, content: before }]);
  const head = extractFacts([{ path, content: after }]);
  const diff = diffFacts(base, head);
  const { findings } = evaluateRules(RECOMMENDED_RULES, diff, base, head);
  return {
    head,
    diff,
    pairs: findings.map(f => [f.ruleId, f.event.entityId])
  };
}

const protoCases = [
  ["scalar becomes repeated", "Event.tag", "string", "repeated string"],
  ["scalar becomes singular", "Event.tag", "repeated string", "string"],
  ["message becomes repeated in a nested message", "Event.Nested.tag", "Item", "repeated Item"],
  ["message becomes singular in a nested message", "Event.Nested.tag", "repeated Item", "Item"],
  ["field changes type and cardinality together", "Event.tag", "string", "repeated bytes"]
];

for (const [name, field, before, after] of protoCases) {
  test(`protobuf: ${name}`, () => {
    const schema = type => {
      const declaration = `${type} tag = 3;`;
      const body = field === "Event.Nested.tag" ? `message Nested { ${declaration} }` : declaration;
      return `syntax = "proto3"; message Item {} message Event { ${body} }`;
    };
    const result = compare("file.proto", schema(before), schema(after));
    const entityId = `proto.field:${field}`;
    assert.deepEqual(result.pairs, [["proto-field-type-changed", entityId]]);
    assert.deepEqual(
      result.diff.events
        .filter(e => e.type === "proto.field_type_changed")
        .map(e => [e.entityId, e.before, e.after, e.message]),
      [[entityId, before, after, `Protobuf field '${field}' type changed from '${before}' to '${after}'`]]
    );
  });
}

const unchangedProtoCases = [
  ["adding optional", "proto3", "string", "optional string"],
  ["removing optional", "proto3", "optional string", "string"],
  ["required becomes optional", "proto2", "required string", "optional string"],
  ["equivalent map value type spelling", "proto3", "map<string, Item>", "map<string, .Item>"]
];

for (const [name, syntax, before, after] of unchangedProtoCases) {
  test(`protobuf: ${name} produces no finding`, () => {
    const schema = type => `syntax = "${syntax}"; message Item {} message Event { ${type} tag = 3; }`;
    const result = compare("file.proto", schema(before), schema(after));
    assert.deepEqual(result.pairs, []);
  });
}

const composeCases = [
  ["[::]:8080:80", "::", "8080", "80", "tcp", true],
  ["[::]:8080:80/udp", "::", "8080", "80", "udp", true],
  ["[::]::80", "::", null, "80", "tcp", false],
  ["[::]:8000-8005:80-85", "::", "8000-8005", "80-85", "tcp", true],
  ["[::1]:8080:80", "::1", "8080", "80", "tcp", false],
  ["[2001:db8::1]:8080:80", "2001:db8::1", "8080", "80", "tcp", false],
  ["0.0.0.0:8080:80", "0.0.0.0", "8080", "80", "tcp", true],
  ["0.0.0.0:8080:80/udp", "0.0.0.0", "8080", "80", "udp", true],
  ["0.0.0.0::80", "0.0.0.0", null, "80", "tcp", false],
  ["0.0.0.0:8000-8005:80-85", "0.0.0.0", "8000-8005", "80-85", "tcp", true],
  ["192.0.2.1:8080:80", "192.0.2.1", "8080", "80", "tcp", false],
  ["${HOST:-0.0.0.0}:8080:80", "0.0.0.0", "8080", "80", "tcp", true]
];

function compose(port) {
  return compare(
    "compose.yml",
    "services:\n  web:\n    image: nginx\n",
    `services:\n  web:\n    image: nginx\n    ports:\n      - '${port}'\n`
  );
}

for (const [port, hostIp, host, container, protocol, bindAll] of composeCases) {
  test(`Compose: ${port}`, () => {
    const result = compose(port);
    const expected = bindAll ? [["no-all-interfaces-port-binding", "service:web"]] : [];
    assert.deepEqual(result.pairs, expected);
    const service = result.head.entities.find(e => e.id === "service:web");
    assert.deepEqual(service.attrs.ports, [
      { host, hostIp, container, protocol, published: host !== null, bindAll }
    ]);
  });
}

test("Compose: unbracketed ::1:8080:80 retains existing behavior", () => {
  const result = compose("::1:8080:80");
  assert.deepEqual(result.pairs, []);
  assert.deepEqual(result.head.entities.find(e => e.id === "service:web").attrs.ports, []);
});
