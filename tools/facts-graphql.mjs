import {
  Source,
  parse,
  buildASTSchema,
  buildSchema,
  concatAST,
  findBreakingChanges,
  findDangerousChanges,
  isObjectType,
  isInterfaceType,
  isUnionType,
  isEnumType,
  isInputObjectType,
  isScalarType,
  isNonNullType,
  print,
  specifiedDirectives,
  visit,
  Kind
} from "graphql";
import path from "node:path";

const STANDARD_SCALARS = new Set(["String", "Int", "Float", "Boolean", "ID"]);

const TYPE_DEFINITION_KINDS = new Set([
  Kind.SCALAR_TYPE_DEFINITION,
  Kind.OBJECT_TYPE_DEFINITION,
  Kind.INTERFACE_TYPE_DEFINITION,
  Kind.UNION_TYPE_DEFINITION,
  Kind.ENUM_TYPE_DEFINITION,
  Kind.INPUT_OBJECT_TYPE_DEFINITION
]);

const EXTENSION_TO_DEFINITION = new Map([
  [Kind.SCALAR_TYPE_EXTENSION, Kind.SCALAR_TYPE_DEFINITION],
  [Kind.OBJECT_TYPE_EXTENSION, Kind.OBJECT_TYPE_DEFINITION],
  [Kind.INTERFACE_TYPE_EXTENSION, Kind.INTERFACE_TYPE_DEFINITION],
  [Kind.UNION_TYPE_EXTENSION, Kind.UNION_TYPE_DEFINITION],
  [Kind.ENUM_TYPE_EXTENSION, Kind.ENUM_TYPE_DEFINITION],
  [Kind.INPUT_OBJECT_TYPE_EXTENSION, Kind.INPUT_OBJECT_TYPE_DEFINITION]
]);

function placeholderDefinition(name, kind) {
  const sdl = kind === "OBJECT"
    ? `type ${name} { _archtourUnknown: Boolean }`
    : kind === "INTERFACE"
      ? `interface ${name} { _archtourUnknown: Boolean }`
      : `scalar ${name}`;
  return parse(new Source(sdl, "archtour-placeholder")).definitions[0];
}

// Normalise federation/framework SDL so buildASTSchema stays strict on duplicate types and other real errors:
// drop unknown directive usages, turn a lone type/schema extension into its definition and add placeholders for unknown types.
function normalizeGraphQLDocument(doc) {
  const knownDirectives = new Set(specifiedDirectives.map(d => d.name));
  for (const def of doc.definitions) {
    if (def.kind === Kind.DIRECTIVE_DEFINITION) knownDirectives.add(def.name.value);
  }

  const withoutUnknownDirectives = visit(doc, {
    enter(node) {
      if (!Array.isArray(node.directives)) return;
      const kept = node.directives.filter(d => knownDirectives.has(d.name.value));
      if (kept.length !== node.directives.length) return { ...node, directives: kept };
    }
  });

  const definedTypes = new Set();
  for (const def of withoutUnknownDirectives.definitions) {
    if (TYPE_DEFINITION_KINDS.has(def.kind)) definedTypes.add(def.name.value);
  }
  const hasSchemaDefinition = withoutUnknownDirectives.definitions.some(d => d.kind === Kind.SCHEMA_DEFINITION);
  let schemaConverted = false;
  const definitions = [];
  for (const def of withoutUnknownDirectives.definitions) {
    const definitionKind = EXTENSION_TO_DEFINITION.get(def.kind);
    if (definitionKind) {
      const name = def.name.value;
      if (!definedTypes.has(name)) {
        definedTypes.add(name);
        definitions.push({ ...def, kind: definitionKind });
      } else {
        definitions.push(def);
      }
      continue;
    }
    if (def.kind === Kind.SCHEMA_EXTENSION) {
      if (hasSchemaDefinition) {
        definitions.push(def);
        continue;
      }
      const hasContent = (def.operationTypes?.length || 0) > 0 || (def.directives?.length || 0) > 0;
      if (!hasContent) continue;
      if (!schemaConverted) {
        schemaConverted = true;
        definitions.push({ ...def, kind: Kind.SCHEMA_DEFINITION });
      } else {
        definitions.push(def);
      }
      continue;
    }
    definitions.push(def);
  }

  const baseDoc = { ...withoutUnknownDirectives, definitions };
  const unknownKinds = new Map();
  const kindRank = { SCALAR: 0, INTERFACE: 1, OBJECT: 2 };
  visit(baseDoc, {
    NamedType(node, _key, parent) {
      const name = node.name.value;
      if (definedTypes.has(name) || STANDARD_SCALARS.has(name)) return;
      let kind = "SCALAR";
      if (parent && (parent.kind === Kind.UNION_TYPE_DEFINITION || parent.kind === Kind.UNION_TYPE_EXTENSION) && Array.isArray(parent.types)) {
        kind = "OBJECT";
      } else if (parent && (
        parent.kind === Kind.OBJECT_TYPE_DEFINITION || parent.kind === Kind.OBJECT_TYPE_EXTENSION ||
        parent.kind === Kind.INTERFACE_TYPE_DEFINITION || parent.kind === Kind.INTERFACE_TYPE_EXTENSION
      ) && Array.isArray(parent.interfaces)) {
        kind = "INTERFACE";
      }
      const previous = unknownKinds.get(name);
      if (!previous || kindRank[kind] > kindRank[previous]) unknownKinds.set(name, kind);
    }
  });

  const unknownTypes = [...unknownKinds.keys()].sort();
  for (const name of unknownTypes) {
    definitions.push(placeholderDefinition(name, unknownKinds.get(name)));
  }
  return { doc: { ...baseDoc, definitions }, unknownTypes };
}

export function isGraphQLFile(filePath) {
  const base = path.basename(filePath);
  return /\.(?:graphql|gql|graphqls)$/i.test(base);
}

/**
 * Parses GraphQL SDL files in a single directory into a unified schema facts representation.
 * Concatenates files in path order.
 * Files that fail alone are reported with a parse error.
 */
export function parseGraphQLFacts(filesInDir, dirPath, getStableId, entities, relations, errors, parseErrors) {
  if (!filesInDir || filesInDir.length === 0) return null;

  // Sort files in path order
  const sortedFiles = [...filesInDir].sort((a, b) => (a.path || "").localeCompare(b.path || ""));

  const parsedDocs = [];
  let hasSoloError = false;

  // 1. Verify each file parses alone (detecting syntax errors on individual files)
  //    Then drop executable definitions (query/mutation/subscription/fragment) so that
  //    client operation files are not treated as schema definitions.
  for (const f of sortedFiles) {
    const filePath = f.path || "unknown";
    const content = typeof f.content === "string" ? f.content.replace(/^\uFEFF/, "") : "";
    try {
      const source = new Source(content, filePath);
      const doc = parse(source);
      // Drop operation and fragment definitions; keep type-system definitions only.
      if (doc && doc.definitions) {
        doc.definitions = doc.definitions.filter(
          (d) => d.kind !== Kind.OPERATION_DEFINITION && d.kind !== Kind.FRAGMENT_DEFINITION
        );
      }
      // A file with no definitions left is not part of the schema.
      if (doc && doc.definitions && doc.definitions.length > 0) {
        parsedDocs.push(doc);
      }
    } catch (err) {
      hasSoloError = true;
      const line = err.locations?.[0]?.line || 1;
      const errEntry = {
        file: filePath,
        path: filePath,
        line,
        error: err.message,
        message: `GraphQL parse error in ${filePath}: ${err.message}`
      };
      errors.push(errEntry);
      parseErrors.push(errEntry);
    }
  }

  if (hasSoloError) {
    return { dir: dirPath, schema: null, error: "One or more GraphQL files failed to parse" };
  }

  // If no file had type-system definitions, this folder is not a schema folder.
  if (parsedDocs.length === 0) {
    return null;
  }

  // 2. Concatenate AST documents and build schema
  let unifiedDoc;
  try {
    unifiedDoc = concatAST(parsedDocs);
  } catch (err) {
    const firstPath = sortedFiles[0]?.path || dirPath;
    const errEntry = {
      file: firstPath,
      path: firstPath,
      error: err.message,
      message: `GraphQL AST concatenation error in ${dirPath}: ${err.message}`
    };
    errors.push(errEntry);
    parseErrors.push(errEntry);
    return { dir: dirPath, schema: null, error: err.message };
  }

  let schema;
  let normalizedDoc = null;
  let unknownTypes = [];
  try {
    const normalized = normalizeGraphQLDocument(unifiedDoc);
    normalizedDoc = normalized.doc;
    unknownTypes = normalized.unknownTypes;
    schema = buildASTSchema(normalizedDoc);
  } catch (err) {
    const firstPath = sortedFiles[0]?.path || dirPath;
    const errEntry = {
      file: firstPath,
      path: firstPath,
      error: err.message,
      message: `GraphQL schema build error in ${dirPath}: ${err.message}`
    };
    errors.push(errEntry);
    parseErrors.push(errEntry);
    return { dir: dirPath, schema: null, error: err.message };
  }

  // 3. Extract facts: gql.type {name, kind}, gql.field {type, name, returnType, args [{name, type, required}]}
  const typeMap = schema.getTypeMap();
  const unknownSet = new Set(unknownTypes);

  for (const [typeName, type] of Object.entries(typeMap)) {
    // Filter out internal introspection types (__*), built-in standard scalars without user astNode and placeholders
    if (typeName.startsWith("__")) continue;
    if (STANDARD_SCALARS.has(typeName) && !type.astNode) continue;
    if (unknownSet.has(typeName)) continue;

    let kind = "OBJECT";
    if (isObjectType(type)) kind = "OBJECT";
    else if (isInterfaceType(type)) kind = "INTERFACE";
    else if (isUnionType(type)) kind = "UNION";
    else if (isEnumType(type)) kind = "ENUM";
    else if (isInputObjectType(type)) kind = "INPUT_OBJECT";
    else if (isScalarType(type)) kind = "SCALAR";

    const astNode = type.astNode;
    const sourceFile = astNode?.loc?.source?.name || sortedFiles[0]?.path || dirPath;
    const sourceLine = astNode?.loc?.startToken?.line || 1;
    const source = { file: sourceFile, line: sourceLine };

    const typeId = getStableId("gql.type", typeName, source);
    entities.push({
      kind: "gql.type",
      id: typeId,
      name: typeName,
      source,
      attrs: {
        name: typeName,
        kind
      }
    });

    // Extract fields
    if (isObjectType(type) || isInterfaceType(type)) {
      const fieldMap = type.getFields();
      for (const [fieldName, fieldDef] of Object.entries(fieldMap)) {
        const fNode = fieldDef.astNode;
        const fSourceFile = fNode?.loc?.source?.name || sourceFile;
        const fSourceLine = fNode?.loc?.startToken?.line || sourceLine;
        const fSource = { file: fSourceFile, line: fSourceLine };

        const fieldId = getStableId("gql.field", `${typeName}.${fieldName}`, fSource);
        const args = (fieldDef.args || []).map(arg => ({
          name: arg.name,
          type: arg.type.toString(),
          required: isNonNullType(arg.type) && arg.defaultValue === undefined
        }));

        entities.push({
          kind: "gql.field",
          id: fieldId,
          name: fieldName,
          source: fSource,
          attrs: {
            type: typeName,
            name: fieldName,
            returnType: fieldDef.type.toString(),
            args
          }
        });
      }
    } else if (isInputObjectType(type)) {
      const fieldMap = type.getFields();
      for (const [fieldName, fieldDef] of Object.entries(fieldMap)) {
        const fNode = fieldDef.astNode;
        const fSourceFile = fNode?.loc?.source?.name || sourceFile;
        const fSourceLine = fNode?.loc?.startToken?.line || sourceLine;
        const fSource = { file: fSourceFile, line: fSourceLine };

        const fieldId = getStableId("gql.field", `${typeName}.${fieldName}`, fSource);
        entities.push({
          kind: "gql.field",
          id: fieldId,
          name: fieldName,
          source: fSource,
          attrs: {
            type: typeName,
            name: fieldName,
            returnType: fieldDef.type.toString(),
            args: []
          }
        });
      }
    }
  }

  let sdl = "";
  try {
    sdl = print(normalizedDoc);
  } catch {}

  return {
    dir: dirPath,
    schema,
    sdl,
    files: sortedFiles.map(f => f.path),
    unknownTypes
  };
}

function isStandardScalarChange(c) {
  if (c.type === "TYPE_REMOVED") {
    for (const s of STANDARD_SCALARS) {
      if (c.description.includes(`scalar ${s}`) || c.description.includes(`Standard scalar ${s}`)) {
        return true;
      }
    }
  }
  return false;
}

const FORBIDDEN_TYPES = new Set([
  "Enum", "Field", "Type", "Input", "Interface", "Union", "Scalar", "Directive",
  "enum", "field", "type", "input", "interface", "union", "scalar", "directive"
]);

const PREDICATE_WORDS = new Set([
  "was", "is", "changed", "has", "no", "added", "defaultvalue"
]);

function getFieldOrTypeSource(typeName, fieldName, primaryEntities, fallbackEntities) {
  const fid = `gql.field:${typeName}.${fieldName}`;
  const fieldEnt = primaryEntities.get(fid) || fallbackEntities.get(fid);
  if (fieldEnt) {
    return fieldEnt.source;
  }
  const tid = `gql.type:${typeName}`;
  const typeEnt = primaryEntities.get(tid) || fallbackEntities.get(tid);
  if (typeEnt) {
    return typeEnt.source;
  }
  return null;
}

function resolveGraphQLEntity(description, dir, primaryEntities, fallbackEntities) {
  let entityId = `gql.schema:${dir}`;
  let source = null;

  // 1. Argument changes: Type.field(arg:) anywhere in the description
  const argMatch = description.match(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\(([A-Za-z_][A-Za-z0-9_]*):?\)/);
  if (argMatch) {
    const typeName = argMatch[1];
    const fieldName = argMatch[2];
    const argName = argMatch[3];
    entityId = `gql.arg:${typeName}.${fieldName}.${argName}`;
    source = getFieldOrTypeSource(typeName, fieldName, primaryEntities, fallbackEntities);
    return { entityId, source };
  }

  // 2. Interface changes: <Type> no longer implements interface <Iface>
  const ifaceMatch = description.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s+no longer implements interface\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
  if (ifaceMatch) {
    const typeName = ifaceMatch[1];
    const ifaceName = ifaceMatch[2];
    entityId = `gql.implements:${typeName}.${ifaceName}`;
    const tid = `gql.type:${typeName}`;
    const typeEnt = primaryEntities.get(tid) || fallbackEntities.get(tid);
    if (typeEnt) {
      source = typeEnt.source;
    }
    return { entityId, source };
  }

  // 3. Union member changes: <Member> was removed from union type <Union>
  const unionMatch = description.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s+was removed from union type\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
  if (unionMatch) {
    const memberName = unionMatch[1];
    const unionName = unionMatch[2];
    entityId = `gql.union:${unionName}.${memberName}`;
    const uid = `gql.type:${unionName}`;
    const unionEnt = primaryEntities.get(uid) || fallbackEntities.get(uid);
    if (unionEnt) {
      source = unionEnt.source;
    }
    return { entityId, source };
  }

  const fieldMatch = description.match(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/);
  if (fieldMatch) {
    const typeName = fieldMatch[1];
    const memberName = fieldMatch[2];
    const fid = `gql.field:${typeName}.${memberName}`;
    const ent = primaryEntities.get(fid) || fallbackEntities.get(fid);
    if (ent) {
      entityId = ent.id;
      source = ent.source;
    } else {
      entityId = fid;
      const tid = `gql.type:${typeName}`;
      const typeEnt = primaryEntities.get(tid) || fallbackEntities.get(tid);
      if (typeEnt) {
        source = typeEnt.source;
      }
    }
    return { entityId, source };
  }

  const leadingMatch = description.match(/^(?:Type|Enum|Input(?:\s+object)?(?:\s+type)?|Interface|Union|Scalar|Directive|Field)\s+@?([A-Za-z_][A-Za-z0-9_]*)\b/i);
  let typeName = null;
  if (leadingMatch && !PREDICATE_WORDS.has(leadingMatch[1].toLowerCase())) {
    typeName = leadingMatch[1];
  } else {
    const firstWordMatch = description.match(/^([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (firstWordMatch) {
      typeName = firstWordMatch[1];
    }
  }

  if (typeName) {
    const tid = `gql.type:${typeName}`;
    const ent = primaryEntities.get(tid) || fallbackEntities.get(tid);
    if (ent) {
      entityId = ent.id;
      source = ent.source;
    } else if (!FORBIDDEN_TYPES.has(typeName)) {
      entityId = tid;
    }
  }

  return { entityId, source };
}

// Only a finding about the placeholder type itself: dropping an interface or a union member of an unknown type is a real change.
function entityTouchesPlaceholder(entityId, placeholders) {
  const owner = String(entityId).split(":")[1]?.split(".")[0];
  return placeholders.has(owner);
}

function unknownTypeParseEvents(baseEntry, headEntry, dir, events) {
  if (!headEntry) return;
  const headUnknown = Array.isArray(headEntry.unknownTypes) ? headEntry.unknownTypes : [];
  if (headUnknown.length === 0) return;
  const file = headEntry.files?.[0] || dir;
  if (!baseEntry) {
    for (const name of headUnknown) {
      const detail = `Unknown type "${name}"`;
      events.push({
        type: "parse.error_new_file",
        entityId: `file:${file}`,
        kind: "file",
        source: { file, line: 1 },
        after: detail,
        error: detail,
        message: `New file '${file}' failed to parse: ${detail}`
      });
    }
    return;
  }
  const baseUnknown = new Set(Array.isArray(baseEntry.unknownTypes) ? baseEntry.unknownTypes : []);
  for (const name of headUnknown) {
    if (baseUnknown.has(name)) continue;
    const detail = `Unknown type "${name}"`;
    events.push({
      type: "parse.error_head",
      entityId: `file:${file}`,
      kind: "file",
      source: { file, line: 1 },
      after: detail,
      error: detail,
      message: detail
    });
  }
}

/**
 * Computes GraphQL schema diffs between base and head.
 * Emits `gql.breaking` and `gql.dangerous` changes from graphql-js.
 */
function emitGraphQLEvents(baseSchema, headSchema, dir, events, baseEntities, headEntities, placeholders, base, head) {
  let breaking = [];
  let dangerous = [];
  try {
    breaking = findBreakingChanges(baseSchema, headSchema);
  } catch {}
  try {
    dangerous = findDangerousChanges(baseSchema, headSchema);
  } catch {}

  const filteredBreaking = breaking.filter(c => !isStandardScalarChange(c));
  const filteredDangerous = dangerous.filter(c => !isStandardScalarChange(c));

  // A moved schema has another folder in head: base is searched by its own folder, head falls back to all entities.
  baseEntities = entitiesForDir(baseEntities, base.entities, dir);
  headEntities = entitiesForDir(headEntities, head.entities, dir);

  for (const c of filteredBreaking) {
    const { entityId, source } = resolveGraphQLEntity(c.description, dir, baseEntities, headEntities);
    if (entityTouchesPlaceholder(entityId, placeholders)) continue;

    events.push({
      type: "gql.breaking",
      changeType: c.type,
      description: c.description,
      entityId,
      source,
      message: c.description
    });
  }

  for (const c of filteredDangerous) {
    const { entityId, source } = resolveGraphQLEntity(c.description, dir, headEntities, baseEntities);
    if (entityTouchesPlaceholder(entityId, placeholders)) continue;

    events.push({
      type: "gql.dangerous",
      changeType: c.type,
      description: c.description,
      entityId,
      source,
      message: c.description
    });
  }
}

// Two services often declare the same type (Query, User). Look names up in this schema's folder first, so a finding
// names the file that changed.
function entitiesForDir(allEntities, list, dir) {
  const scoped = new Map(allEntities);
  for (const e of list || []) {
    if (!e.kind?.startsWith("gql.")) continue;
    const file = (e.source?.file || "").replace(/\\/g, "/");
    if ((file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".") !== dir) continue;
    const id = e.kind === "gql.field" ? `gql.field:${e.attrs?.type}.${e.name}` : `${e.kind}:${e.name}`;
    scoped.set(id, { ...e, id });
  }
  return scoped;
}

export function diffGraphQL(base = {}, head = {}, baseEntities = new Map(), headEntities = new Map()) {
  const events = [];

  const baseSchemas = base._graphqlSchemas || [];
  const headSchemas = head._graphqlSchemas || [];

  const baseDirs = new Set(baseSchemas.map(s => s.dir));
  const headDirs = new Set(headSchemas.map(s => s.dir));
  const allDirs = new Set([...baseDirs, ...headDirs]);
  const usedHeadDirs = new Set();

  for (const dir of allDirs) {
    const baseEntry = baseSchemas.find(s => s.dir === dir);
    const headEntry = headSchemas.find(s => s.dir === dir);

    if (baseEntry?.sdl && (!baseEntry.schema || typeof baseEntry.schema.getTypeMap !== "function")) {
      try {
        baseEntry.schema = buildSchema(baseEntry.sdl);
      } catch {}
    }
    if (headEntry?.sdl && (!headEntry.schema || typeof headEntry.schema.getTypeMap !== "function")) {
      try {
        headEntry.schema = buildSchema(headEntry.sdl);
      } catch {}
    }

    unknownTypeParseEvents(baseEntry, headEntry, dir, events);

    // If base or head failed to build in this directory, do not compute breaking/dangerous changes
    if (baseEntry && !baseEntry.schema) continue;
    if (headEntry && !headEntry.schema) continue;

    // If both schemas are present, run findBreakingChanges and findDangerousChanges
    if (baseEntry?.schema && headEntry?.schema) {
      const placeholders = new Set([
        ...(baseEntry.unknownTypes || []),
        ...(headEntry.unknownTypes || [])
      ]);
      emitGraphQLEvents(baseEntry.schema, headEntry.schema, dir, events, baseEntities, headEntities, placeholders, base, head);
      usedHeadDirs.add(dir);
    }
  }

  // Handle deleted GraphQL schemas: base folder with no head entry
  const deletedEntries = [];
  for (const dir of baseDirs) {
    if (headDirs.has(dir)) continue; // already handled above (or no head entry)
    if (!baseSchemas.some(s => s.dir === dir)) continue;
    const baseEntry = baseSchemas.find(s => s.dir === dir);
    if (!baseEntry?.schema) continue;
    deletedEntries.push({ dir, baseEntry });
  }

  // (a) First pair every removed folder with an unused new folder that has an identical SDL
  const pairedRemovedDirs = new Set();
  for (const { dir, baseEntry } of deletedEntries) {
    const matchDir = [...headDirs].find(d => {
      if (baseDirs.has(d) || usedHeadDirs.has(d)) return false;
      const newEntry = headSchemas.find(s => s.dir === d);
      return Boolean(baseEntry.sdl && newEntry?.sdl === baseEntry.sdl && newEntry?.schema);
    });
    if (!matchDir) continue;
    const newEntry = headSchemas.find(s => s.dir === matchDir);
    usedHeadDirs.add(matchDir);
    pairedRemovedDirs.add(dir);
    const placeholders = new Set([
      ...(baseEntry.unknownTypes || []),
      ...(newEntry.unknownTypes || [])
    ]);
    emitGraphQLEvents(baseEntry.schema, newEntry.schema, dir, events, baseEntities, headEntities, placeholders, base, head);
  }

  // Build comparison target from new head folders (in head but not in base)
  for (const { dir, baseEntry } of deletedEntries) {
    if (pairedRemovedDirs.has(dir)) continue;

    // Find new head folders not in base
    const newHeadDirs = [...headDirs].filter(d => !baseDirs.has(d) && !usedHeadDirs.has(d));
    let targetSchema = null;
    let targetUnknownTypes = [];

    // (b) Merge SDL from all unused new head folders; mark them used only when the merge builds
    if (newHeadDirs.length > 0) {
      const sdls = [];
      const contributors = [];
      for (const newDir of newHeadDirs) {
        const newEntry = headSchemas.find(s => s.dir === newDir);
        if (newEntry && newEntry.sdl) {
          sdls.push(newEntry.sdl);
          contributors.push(newDir);
        }
      }
      if (sdls.length > 0) {
        const mergedSdl = sdls.join("\n");
        try {
          targetSchema = buildSchema(mergedSdl);
          if (targetSchema) {
            for (const newDir of contributors) {
              usedHeadDirs.add(newDir);
              targetUnknownTypes.push(...(headSchemas.find(s => s.dir === newDir)?.unknownTypes || []));
            }
          }
        } catch {}
      }
    }

    // (c) Merge failed: pick the single unused new folder with the fewest breaking changes
    if (!targetSchema) {
      let bestDir = null;
      let bestCount = Infinity;
      for (const newDir of newHeadDirs) {
        const newEntry = headSchemas.find(s => s.dir === newDir);
        if (!newEntry?.schema) continue;
        let count;
        try {
          count = findBreakingChanges(baseEntry.schema, newEntry.schema).length;
        } catch {
          continue;
        }
        if (count < bestCount) {
          bestCount = count;
          bestDir = newDir;
        }
      }
      if (bestDir) {
        const newEntry = headSchemas.find(s => s.dir === bestDir);
        targetSchema = newEntry.schema;
        usedHeadDirs.add(bestDir);
        targetUnknownTypes = [...(newEntry.unknownTypes || [])];
      }
    }

    // (d) Use empty schema placeholder
    if (!targetSchema) {
      try {
        targetSchema = buildSchema("type Query { _archtourEmpty: Boolean }");
      } catch {}
    }

    if (targetSchema) {
      const placeholders = new Set([
        ...(baseEntry.unknownTypes || []),
        ...targetUnknownTypes
      ]);
      emitGraphQLEvents(baseEntry.schema, targetSchema, dir, events, baseEntities, headEntities, placeholders, base, head);
    }
  }

  return events;
}
