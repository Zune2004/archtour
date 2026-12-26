const SIZE_LIMITS = [
  ["maxItems", true], ["maxLength", true], ["maxProperties", true],
  ["minItems", false], ["minLength", false], ["minProperties", false]
];
const NUMBER_LIMITS = [
  ["maximum", "exclusiveMaximum", true], ["minimum", "exclusiveMinimum", false]
];
const TEXT_LIMITS = ["format", "pattern"];
// ponytail: schemas that refer to each other have exponentially many field paths. Shallow fields come first and the
// rest is not compared. A field missing on one side is never reported.
const MAX_FIELDS = 1000;

function tighter(value, previous, upper) {
  return previous === undefined || (upper ? value < previous : value > previous);
}

function tighterBound(bound, previous, upper) {
  return tighter(bound.value, previous?.value, upper) ||
    (bound.value === previous.value && bound.exclusive && !previous.exclusive);
}

function enumValue(value) {
  if (Array.isArray(value)) return value.map(enumValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, enumValue(value[key])]));
  }
  return value;
}

function addConstraints(limits, origins, schema, modern, owner) {
  function set(key, value, combines = false) {
    if (combines && Object.hasOwn(limits, key) &&
        JSON.stringify(origins[key]) !== JSON.stringify(owner)) {
      origins[key] = null;
    } else {
      origins[key] = owner;
    }
    limits[key] = value;
  }
  for (const [key, upper] of SIZE_LIMITS) {
    const value = schema[key];
    if (Number.isInteger(value) && value >= 0 && (upper || value > 0) &&
        tighter(value, limits[key], upper)) set(key, value);
  }
  for (const [key, exclusive, upper] of NUMBER_LIMITS) {
    const bounds = [];
    if (Number.isFinite(schema[key])) {
      bounds.push({ value: schema[key], exclusive: !modern && schema[exclusive] === true });
    }
    if (Number.isFinite(schema[exclusive])) {
      bounds.push({ value: schema[exclusive], exclusive: true });
    }
    for (const bound of bounds) {
      if (tighterBound(bound, limits[key], upper)) set(key, bound);
    }
  }
  for (const key of TEXT_LIMITS) {
    if (typeof schema[key] === "string") {
      const values = limits[key] || [];
      if (!values.includes(schema[key])) set(key, [...values, schema[key]], true);
    }
  }
  if (schema.additionalProperties === false) set("additionalProperties", false, true);
  if (Array.isArray(schema.enum)) {
    const values = new Map(schema.enum.map(value => {
      const normalized = enumValue(value);
      return [JSON.stringify(normalized), normalized];
    }));
    set("enum", limits.enum
      ? limits.enum.filter(value => values.has(JSON.stringify(value)))
      : [...values.keys()].sort().map(key => values.get(key)), true);
  }
}

function propertyPath(name) {
  return /^[A-Za-z_][\w-]*$/.test(name) ? "." + name : "[" + JSON.stringify(name) + "]";
}

export function createRequestLimitCollector(doc, resolvePointer) {
  const swagger = doc.swagger === "2.0";
  const modern = /^3\.[1-9]\d*\./.test(doc.openapi);
  const cache = new WeakMap();
  const refCache = new Map();

  function collect(root) {
    const fields = {};
    const origins = {};
    const queue = [[[[root, null]], "", new Set()]];
    for (let i = 0; i < queue.length && i < MAX_FIELDS; i++) {
      collectField(...queue[i], fields, origins, queue);
    }
    return { fields, origins, truncated: queue.length > MAX_FIELDS };
  }

  function collectField(schemas, path, active, fields, origins, queue) {
    // allOf and reference siblings contribute jointly to the same field and its children.
    const pending = [...schemas];
    const seen = new Set();
    const children = new Map();
    const limits = {};
    const owners = {};
    let exists = false;

    function addChild(key, schema, owner) {
      if (!children.has(key)) children.set(key, []);
      children.get(key).push([schema, owner && [owner[0], owner[1] + key]]);
    }

    while (pending.length) {
      const [schema, owner] = pending.pop();
      if (typeof schema === "boolean") {
        exists = true;
        continue;
      }
      if (!schema || typeof schema !== "object" || seen.has(schema) || active.has(schema)) continue;
      seen.add(schema);
      if (Object.hasOwn(schema, "$ref")) {
        pending.push([resolvePointer(doc, schema.$ref), [schema.$ref, ""]]);
        if (!modern || Object.keys(schema).length === 1) continue;
      }
      exists = true;
      addConstraints(limits, owners, schema, modern, owner);
      if (Array.isArray(schema.allOf)) {
        for (const member of schema.allOf) pending.push([member, owner]);
      }
      for (const [name, property] of Object.entries(schema.properties || {})) {
        addChild(propertyPath(name), property, owner);
      }
      if (schema.items !== undefined) addChild("[]", schema.items, owner);
    }
    if (!exists) return;
    for (const key of TEXT_LIMITS) limits[key]?.sort();
    fields[path] = limits;
    if (Object.values(owners).some(Boolean)) origins[path] = owners;
    const above = new Set([...active, ...seen]);
    for (const [key, definitions] of children) queue.push([definitions, path + key, above]);
  }

  function fieldsFor(schema) {
    if (typeof schema === "boolean") return collect(schema);
    if (!schema || typeof schema !== "object") return null;
    // Simple reference wrappers are often distinct objects pointing at the same schema.
    const bareRef = typeof schema.$ref === "string" && (!modern || Object.keys(schema).length === 1);
    const bySchema = bareRef ? refCache : cache;
    const key = bareRef ? schema.$ref : schema;
    if (!bySchema.has(key)) bySchema.set(key, collect(schema));
    return bySchema.get(key);
  }

  return function requestLimits(requestBody, parameters) {
    const variants = [];
    function add(prefix, media, schema) {
      const collected = fieldsFor(schema);
      if (collected && Object.hasOwn(collected.fields, "")) {
        const { fields, origins, truncated } = collected;
        variants.push([prefix, media, fields, { origins, truncated }]);
      }
    }
    function addContent(prefix, content) {
      for (const [media, entry] of Object.entries(content || {})) add(prefix, media, entry?.schema);
    }

    addContent("body", requestBody?.content);
    for (const { name, in: location, parameter } of parameters) {
      const prefix = location === "body" ? "body" : (location || "parameter") + propertyPath(name);
      addContent(prefix, parameter.content);
      const schema = parameter.schema ?? (swagger && location !== "body" ? parameter : undefined);
      add(prefix, "", schema);
    }
    return variants;
  };
}

function compareLimits(before, after) {
  const changes = [];
  const add = (key, oldValue, newValue, oldKey = key) => changes.push([oldKey, oldValue, key, newValue]);
  for (const [key, upper] of SIZE_LIMITS) {
    if (after[key] !== undefined && tighter(after[key], before[key], upper)) {
      add(key, before[key] ?? null, after[key]);
    }
  }
  for (const [key, exclusive, upper] of NUMBER_LIMITS) {
    if (after[key] && tighterBound(after[key], before[key], upper)) {
      const newKey = after[key].exclusive ? exclusive : key;
      const oldKey = before[key] ? (before[key].exclusive ? exclusive : key) : newKey;
      add(newKey, before[key]?.value ?? null, after[key].value, oldKey);
    }
  }
  for (const key of TEXT_LIMITS) {
    const previous = before[key] || [];
    const next = after[key] || [];
    const display = values => values.length > 1 ? values : values[0] ?? null;
    if (next.some(value => !previous.includes(value))) add(key, display(previous), display(next));
  }
  if (before.additionalProperties !== false && after.additionalProperties === false) {
    add("additionalProperties", true, false);
  }
  if (after.enum) {
    const values = new Set(after.enum.map(value => JSON.stringify(value)));
    if (!before.enum || before.enum.some(value => !values.has(JSON.stringify(value)))) {
      add("enum", before.enum ?? null, after.enum);
    }
  }
  return changes;
}

function describeChanges(changes) {
  const display = value => value === null ? "unset" : JSON.stringify(value);
  return changes.map(([oldKey, oldValue, newKey, newValue]) => {
    const former = oldKey === newKey ? display(oldValue) : oldKey + " " + display(oldValue);
    const values = "from " + former + " to " + display(newValue);
    if (newKey === "pattern") return "pattern changed: values that were accepted may now be refused (" + values + ")";
    return newKey + (newKey === "format" ? " changed " : " tightened ") + values;
  }).join("; ");
}

function changedFields(oldFields, fields, cache) {
  if (!cache.has(oldFields)) cache.set(oldFields, new WeakMap());
  const byHead = cache.get(oldFields);
  if (!byHead.has(fields)) {
    const changed = [];
    for (const [suffix, limits] of Object.entries(fields)) {
      if (!Object.hasOwn(oldFields, suffix)) continue;
      const changes = compareLimits(oldFields[suffix], limits);
      if (changes.length) changed.push([suffix, changes]);
    }
    byHead.set(fields, changed);
  }
  return byHead.get(fields);
}

function fieldEvent(entityId, source, fieldPath, variants) {
  variants.sort(([a], [b]) => a.localeCompare(b));
  const first = variants[0][1];
  const uniform = variants.every(([, changes]) => JSON.stringify(changes) === JSON.stringify(first));
  const side = (key, value) => {
    const values = changes => Object.fromEntries(changes.map(change => [change[key], change[value]]));
    return uniform ? values(first) : Object.fromEntries(variants.map(([media, changes]) => [media, values(changes)]));
  };
  const detail = uniform ? describeChanges(first) : variants.map(([media, changes]) =>
    media + " (" + describeChanges(changes) + ")").join("; ");
  const event = {
    type: "api.request_limit_tightened",
    kind: "api.route",
    entityId,
    source,
    fieldPath,
    before: side(0, 1),
    after: side(2, 3)
  };
  return { event, detail };
}

const nextStep = ". Keep accepting requests that met the previous constraints.";

export function createRequestLimitDiff(events) {
  const cache = new WeakMap();
  const namedFields = new Map();

  function compare(base, head, entityId, source) {
    const previous = new Map((base.attrs?.requestLimits || []).map(([prefix, media, fields]) =>
      [JSON.stringify([prefix, media]), fields]));
    const byField = new Map();
    for (const [prefix, media, fields, metadata] of head.attrs?.requestLimits || []) {
      const oldFields = previous.get(JSON.stringify([prefix, media]));
      if (!oldFields) continue;
      for (const [suffix, changes] of changedFields(oldFields, fields, cache)) {
        const fieldPath = prefix + suffix;
        const byOwner = new Map();
        for (const change of changes) {
          const keyword = change[2];
          const bound = NUMBER_LIMITS.find(([, exclusive]) => exclusive === keyword);
          const owner = metadata?.origins?.[suffix]?.[bound?.[0] ?? keyword] ?? null;
          const key = JSON.stringify(owner);
          if (!byOwner.has(key)) byOwner.set(key, { owner, changes: [] });
          byOwner.get(key).changes.push(change);
        }
        for (const { owner, changes: ownedChanges } of byOwner.values()) {
          const key = JSON.stringify([fieldPath, owner]);
          if (!byField.has(key)) byField.set(key, { fieldPath, owner, variants: [] });
          byField.get(key).variants.push([media || "parameter schema", ownedChanges]);
        }
      }
    }

    const orderedFields = [...byField.values()].sort(({ fieldPath: a }, { fieldPath: b }) =>
      Number(a > b) - Number(a < b));
    for (const { fieldPath, owner, variants } of orderedFields) {
      const { event, detail } = fieldEvent(entityId, source, fieldPath, variants);
      if (!owner) {
        event.message = head.name + " request field " + fieldPath + ": " + detail + nextStep;
        events.push(event);
        continue;
      }

      const key = JSON.stringify([source.file, ...owner]);
      if (!namedFields.has(key)) {
        [event.schemaRef, event.schemaFieldPath] = owner;
        namedFields.set(key, { event, owner, operations: new Map(), details: new Set() });
        events.push(event);
      }
      const group = namedFields.get(key);
      group.operations.set(head.name, entityId);
      group.details.add(detail);
    }
  }

  function finish() {
    for (const { event, owner: [ref, suffix], operations, details } of namedFields.values()) {
      event.affectedOperations = [...operations].map(([name, entityId]) => ({ name, entityId }));
      const names = [...operations.keys()].slice(0, 3).join(", ");
      const more = operations.size > 3 ? " and " + (operations.size - 3) + " more" : "";
      const field = suffix ? " field " + suffix : "";
      event.message = "Request schema " + ref + field + " (" + names + more + "): " +
        [...details].join("; ") + nextStep;
    }
  }

  return { compare, finish };
}

export function reportIncompleteRequestLimits(baseSources, headSources, events) {
  const filePath = source => source.path.replace(/\\/g, "/");
  const previous = new Map(baseSources.filter(source => source.kind === "API" && source.content)
    .map(source => [filePath(source), source]));
  for (const head of headSources) {
    if (head.kind !== "API" || !head.content) continue;
    const file = filePath(head);
    const base = previous.get(file);
    if (!base || head.content === base.content ||
        !(head.requestLimitsTruncated || base.requestLimitsTruncated)) continue;
    events.push({
      type: "api.request_limit_comparison_incomplete",
      kind: "file",
      entityId: "file:" + file,
      source: { file },
      message: "The request body in '" + file + "' was too large to compare fully (" +
        MAX_FIELDS.toLocaleString("en-US") + "-field limit). Review request constraints in this file manually."
    });
    previous.delete(file);
  }
}
