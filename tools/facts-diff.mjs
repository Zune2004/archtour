import { createRequestLimitDiff, reportIncompleteRequestLimits } from "./facts-openapi-limits.mjs";
import { diffSqlFacts, isSqlMigrationCandidate } from "./facts-sql.mjs";

import { diffGraphQL, isGraphQLFile } from "./facts-graphql.mjs";
import { diffProto } from "./facts-proto.mjs";
import { diffTerraformFacts } from "./facts-terraform.mjs";

// Risk-attribute events that may be emitted for newly added entities (safe defaults)
export const RISK_ATTRIBUTE_EVENTS = [
  "service.privileged_enabled",
  "service.host_network_enabled",
  "service.docker_socket_mounted",
  "service.host_mount_added",
  "service.port_published",
  "compose.port_exposed",
  "service.registry_changed",
  "k8s.privileged_enabled",
  "k8s.privilege_escalation_allowed",
  "k8s.run_as_root",
  "k8s.host_network_enabled",
  "k8s.host_pid_enabled",
  "k8s.host_ipc_enabled",
  "k8s.host_path_added",
  "k8s.capability_added",
  "k8s.limits_missing_new",
  "k8s.registry_changed",
  "k8s.service_exposed",
  "k8s.ingress_tls_removed",
  "k8s.ingress_host_added",
  "api.security_removed",
  "api.route_public"
];

// Change-only events that must NEVER fire for newly added entities (only existing entities)
export const CHANGE_ONLY_EVENTS = [
  "db.field_made_required",
  "db.field_type_changed",
  "db.field_unique_added",
  "service.image_changed",
  "sql.type_narrowed",
  "sql.not_null_without_default",
  "api.request_limit_tightened",
  "proto.field_number_changed"
];

// Whether a k8s container may run as root, and how to say it. runAsUser > 0 is never root. "Not set" is reported honestly:
// the image's USER applies, which is often root (Pod Security "restricted" requires runAsNonRoot: true).
function runAsRootState(attrs) {
  if (attrs.runAsUser === 0) return { after: "runAsUser: 0", text: "runs as root (runAsUser: 0)" };
  if (typeof attrs.runAsUser === "number" && attrs.runAsUser > 0) return null;
  if (attrs.runAsNonRoot === true) return null;
  if (attrs.runAsNonRootSet === false) {
    return { after: "runAsNonRoot: not set", text: "does not set runAsNonRoot (the image's user, often root, applies)" };
  }
  return { after: "runAsNonRoot: false", text: "sets runAsNonRoot: false (may run as root)" };
}

const normPath = p => (p || "").replace(/\\/g, "/");
const directory = file => file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
const entityFile = entity => normPath(entity.source?.file);
const modelKey = (name, entity) => JSON.stringify([name, entityFile(entity)]);

function groupRepeatableEntities(entities) {
  const byId = new Map();
  for (const entity of entities) {
    const { id, kind } = entity;
    if (kind !== "service" && kind !== "db.model" && kind !== "db.field" &&
        kind !== "api.route" && !kind?.startsWith("k8s.")) continue;
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(entity);
  }
  return byId;
}

function entityLayers(baseList, headList, baseEntities, headEntities) {
  const layers = [{ base: new Map(baseEntities), head: new Map(headEntities) }];
  const baseGroups = groupRepeatableEntities(baseList);
  const headGroups = groupRepeatableEntities(headList);
  for (const id of new Set([...baseGroups.keys(), ...headGroups.keys()])) {
    const before = baseGroups.get(id) || [];
    const after = headGroups.get(id) || [];
    if (before.length <= 1 && after.length <= 1) continue;

    // Match same-file occurrences first, consuming each file's head indices in order.
    const headIndices = new Map();
    for (let i = after.length - 1; i >= 0; i--) {
      const file = entityFile(after[i]);
      if (!file) continue;
      if (!headIndices.has(file)) headIndices.set(file, []);
      headIndices.get(file).push(i);
    }
    const pairedHead = new Set();
    const remainingBase = [];
    const pairs = [];
    for (const entity of before) {
      const index = headIndices.get(entityFile(entity))?.pop();
      if (index === undefined) {
        remainingBase.push(entity);
      } else {
        pairedHead.add(index);
        pairs.push([entity, after[index]]);
      }
    }
    const remainingHead = after.filter((_, index) => !pairedHead.has(index));
    for (let i = 0; i < Math.max(remainingBase.length, remainingHead.length); i++) {
      pairs.push([remainingBase[i], remainingHead[i]]);
    }
    for (const [i, [base, head]] of pairs.entries()) {
      const layer = (layers[i] ??= { base: new Map(), head: new Map() });
      if (base) layer.base.set(id, base);
      if (head) layer.head.set(id, head);
    }
  }
  return layers;
}

// P1/P2: Prisma model & field rename detection
function detectPrismaRenames(layers, headList, events) {
  const renamed = new Set();
  const removedModels = [];
  const addedModels = [];
  const removedFields = [];
  const addedFields = [];
  const repeatedIds = new Set();
  for (const [index, { base, head }] of layers.entries()) {
    for (const [id, entity] of base) {
      if (index > 0 && (entity.kind === "db.model" || entity.kind === "db.field")) repeatedIds.add(id);
      if (head.has(id)) continue;
      if (entity.kind === "db.model") removedModels.push(entity);
      if (entity.kind === "db.field") removedFields.push(entity);
    }
    for (const [id, entity] of head) {
      if (index > 0 && (entity.kind === "db.model" || entity.kind === "db.field")) repeatedIds.add(id);
      if (base.has(id)) continue;
      if (entity.kind === "db.model") addedModels.push(entity);
      if (entity.kind === "db.field") addedFields.push(entity);
    }
  }

  const isRepeated = entity => repeatedIds.has(entity.id) ||
    (entity.kind === "db.field" && repeatedIds.has("db.model:" + entity.attrs?.model));

  // A rename's old and new IDs can land in different layers.
  function findMatch(candidates, entity, matches) {
    if (repeatedIds.size === 0) return candidates.find(matches);
    return candidates.find(candidate => entityFile(candidate) === entityFile(entity) && matches(candidate)) ||
      (!isRepeated(entity) && candidates.find(candidate => !isRepeated(candidate) && matches(candidate)));
  }

  const modelRenames = new Map();
  for (const hm of addedModels) {
    if (hm.attrs?.mappedTable) {
      const bm = findMatch(removedModels, hm, b =>
        (b.attrs?.mappedTable || b.attrs?.tableName || b.name) === hm.attrs.mappedTable
      );
      if (bm) {
        modelRenames.set(bm, hm);
        renamed.add(hm);
        renamed.add(bm);
        events.push({
          type: "db.model_renamed",
          entityId: hm.id,
          kind: "db.model",
          before: bm.name,
          after: hm.name,
          source: hm.source,
          message: `Database model '${bm.name}' was renamed to '${hm.name}'`
        });
      }
    }
  }

  const renamedBaseModels = [...modelRenames.keys()];
  const oldModelsByNewModel = new Map([...modelRenames].map(([oldModel, newModel]) => [newModel, oldModel]));
  const renamedHeadModels = [...oldModelsByNewModel.keys()];
  for (const hf of addedFields) {
    if (hf.attrs?.mappedColumn) {
      const headModel = findMatch(renamedHeadModels, hf, h => h.name === hf.attrs?.model);
      const oldModel = oldModelsByNewModel.get(headModel);
      const targetBaseModelName = oldModel?.name ?? hf.attrs?.model;
      const bf = findMatch(removedFields, hf, b =>
        b.attrs?.model === targetBaseModelName &&
        (b.attrs?.mappedColumn || b.attrs?.columnName || b.attrs?.name) === hf.attrs.mappedColumn
      );
      if (bf) {
        renamed.add(hf);
        renamed.add(bf);
        events.push({
          type: "db.field_renamed",
          entityId: hf.id,
          kind: "db.field",
          before: `${bf.attrs?.model}.${bf.attrs?.name}`,
          after: `${hf.attrs?.model}.${hf.attrs?.name}`,
          source: hf.source,
          message: `Database field '${bf.attrs?.model}.${bf.attrs?.name}' was renamed to '${hf.attrs?.model}.${hf.attrs?.name}'`
        });
      }
    }
  }

  // Fields in a renamed model can keep their column names.
  const headFields = headList.filter(e => e.kind === "db.field");
  for (const bf of removedFields) {
    if (renamed.has(bf)) continue;
    const oldModel = findMatch(renamedBaseModels, bf, b => b.name === bf.attrs?.model);
    const newModel = modelRenames.get(oldModel);
    if (newModel) {
      const bCol = bf.attrs?.mappedColumn || bf.attrs?.columnName || bf.attrs?.name;
      const matchingHeadField = findMatch(headFields, newModel, h =>
        h.attrs?.model === newModel.name &&
        (h.attrs?.mappedColumn || h.attrs?.columnName || h.attrs?.name) === bCol
      );
      if (matchingHeadField) {
        renamed.add(bf);
        renamed.add(matchingHeadField);
      }
    }
  }

  const removedModelKeys = new Set(removedModels.filter(e => !renamed.has(e)).map(e => modelKey(e.name, e)));
  return { renamed, removedModelKeys };
}

// Match normalized paths so a path parameter rename keeps the same route.
const routeKey = ent => String(ent.name).replace(/\{[^}]*\}/g, "{}");
function indexRouteFiles(entities) {
  const byRoute = new Map();
  for (const ent of entities) {
    if (ent.kind !== "api.route") continue;
    const key = routeKey(ent);
    if (!byRoute.has(key)) byRoute.set(key, new Set());
    byRoute.get(key).add(entityFile(ent));
  }
  return byRoute;
}

function diffEntityLayer(baseEntities, headEntities, {
  events, isTruncated, isFromFileWithParseError, renamed, removedModelKeys,
  baseModelNames, baseModelsByName, baseModelsByFile, baseRouteFiles, headRouteFiles, headSpecFiles, requestLimitDiff
}) {
  // 1. Added Entities (only when not truncated)
  if (!isTruncated) {
    for (const [id, headEnt] of headEntities.entries()) {
      if (!baseEntities.has(id)) {
        if (renamed.has(headEnt)) {
          // Handled by rename events above
          continue;
        }
        if (headEnt.kind === "api.route") {
          events.push({
            type: "api.route_added",
            entityId: headEnt.id,
            kind: headEnt.kind,
            after: headEnt.name,
            source: headEnt.source,
            message: `API route '${headEnt.name}' was added`
          });
        } else if (headEnt.kind === "gql.field" || headEnt.kind === "proto.field" || headEnt.kind === "proto.package") {
          // Suppress generic entity.added for fields / package
        } else {
          events.push({
            type: "entity.added",
            entityId: headEnt.id,
            kind: headEnt.kind,
            after: headEnt.name,
            source: headEnt.source,
            message: `${headEnt.kind} '${headEnt.name}' was added`
          });
        }

        const source = headEnt.source;
        const hAttrs = headEnt.attrs || {};

        // 1. Compose Service safe defaults
        if (headEnt.kind === "service") {
          if (hAttrs.privileged) {
            events.push({
              type: "service.privileged_enabled",
              entityId: id,
              kind: "service",
              before: null,
              after: true,
              new: true,
              source,
              message: `New service '${headEnt.name}' enabled privileged mode`
            });
          }
          if (hAttrs.networkModeHost) {
            events.push({
              type: "service.host_network_enabled",
              entityId: id,
              kind: "service",
              before: null,
              after: true,
              new: true,
              source,
              message: `New service '${headEnt.name}' enabled host network mode`
            });
          }
          if (hAttrs.dockerSocket) {
            events.push({
              type: "service.docker_socket_mounted",
              entityId: id,
              kind: "service",
              before: null,
              after: true,
              new: true,
              source,
              message: `New service '${headEnt.name}' mounted docker socket`
            });
          }
          const hMounts = Array.isArray(hAttrs.hostMounts) ? hAttrs.hostMounts : [];
          for (const m of hMounts) {
            events.push({
              type: "service.host_mount_added",
              entityId: id,
              kind: "service",
              before: null,
              after: m,
              new: true,
              source,
              message: `New service '${headEnt.name}' added host mount '${m}'`
            });
          }
          const hPorts = Array.isArray(hAttrs.ports) ? hAttrs.ports : [];
          for (const hp of hPorts) {
            if (hp && hp.published && hp.bindAll) {
              events.push({
                type: "service.port_published",
                entityId: id,
                kind: "service",
                before: null,
                after: hp,
                new: true,
                source,
                message: `New service '${headEnt.name}' published port ${hp.host}:${hp.container}/${hp.protocol} (all interfaces)`
              });
            }
          }
          if (hAttrs.registry && hAttrs.registry !== "docker.io") {
            events.push({
              type: "service.registry_changed",
              entityId: id,
              kind: "service",
              before: null,
              after: hAttrs.registry,
              new: true,
              source,
              message: `New service '${headEnt.name}' registry changed from 'null' to '${hAttrs.registry}'`
            });
          }
        }

        // 2. Kubernetes Container safe defaults
        if (headEnt.kind === "k8s.container") {
          if (hAttrs.privileged) {
            events.push({
              type: "k8s.privileged_enabled",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: true,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' enabled privileged mode`
            });
          }
          if (hAttrs.allowPrivilegeEscalation) {
            events.push({
              type: "k8s.privilege_escalation_allowed",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: true,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' allowed privilege escalation`
            });
          }
          const rootState = runAsRootState(hAttrs);
          if (rootState) {
            events.push({
              type: "k8s.run_as_root",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: rootState.after,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' ${rootState.text}`
            });
          }
          if (hAttrs.hostNetwork) {
            events.push({
              type: "k8s.host_network_enabled",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: true,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host network`
            });
          }
          if (hAttrs.hostPID) {
            events.push({
              type: "k8s.host_pid_enabled",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: true,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host PID`
            });
          }
          if (hAttrs.hostIPC) {
            events.push({
              type: "k8s.host_ipc_enabled",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: true,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host IPC`
            });
          }
          const hMounts = Array.isArray(hAttrs.hostPathMounts) ? hAttrs.hostPathMounts : [];
          for (const m of hMounts) {
            events.push({
              type: "k8s.host_path_added",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: m,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' added hostPath mount '${m}'`
            });
          }
          const hCaps = Array.isArray(hAttrs.capAdd) ? hAttrs.capAdd : [];
          for (const c of hCaps) {
            events.push({
              type: "k8s.capability_added",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: c,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' added capability '${c}'`
            });
          }
          if (!hAttrs.hasCpuLimit && !hAttrs.hasMemoryLimit) {
            events.push({
              type: "k8s.limits_missing_new",
              entityId: id,
              kind: "k8s.container",
              before: null,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' has no resource limits`
            });
          }
          if (hAttrs.registry && hAttrs.registry !== "docker.io") {
            events.push({
              type: "k8s.registry_changed",
              entityId: id,
              kind: "k8s.container",
              before: null,
              after: hAttrs.registry,
              new: true,
              source,
              message: `New container '${headEnt.name}' in workload '${hAttrs.workload}' registry changed from 'null' to '${hAttrs.registry}'`
            });
          }
        }

        // 3. Kubernetes Service safe defaults
        if (headEnt.kind === "k8s.service") {
          if (hAttrs.type === "LoadBalancer" || hAttrs.type === "NodePort") {
            events.push({
              type: "k8s.service_exposed",
              entityId: id,
              kind: "k8s.service",
              before: null,
              after: hAttrs.type,
              new: true,
              source,
              message: `New service '${headEnt.name}' exposed as ${hAttrs.type}`
            });
          }
        }

        // 4. Kubernetes Ingress safe defaults
        if (headEnt.kind === "k8s.ingress") {
          if (!hAttrs.tls) {
            events.push({
              type: "k8s.ingress_tls_removed",
              entityId: id,
              kind: "k8s.ingress",
              before: null,
              after: false,
              new: true,
              source,
              message: `New ingress '${headEnt.name}' has no TLS configuration`
            });
          }
          const hHosts = Array.isArray(hAttrs.hosts) ? hAttrs.hosts : [];
          for (const h of hHosts) {
            events.push({
              type: "k8s.ingress_host_added",
              entityId: id,
              kind: "k8s.ingress",
              before: null,
              after: h,
              new: true,
              source,
              message: `New ingress '${headEnt.name}' added host '${h}'`
            });
          }
        }

        // 5. OpenAPI Route safe defaults
        if (headEnt.kind === "api.route") {
          if (!hAttrs.security) {
            events.push({
              type: "api.route_public",
              entityId: id,
              kind: "api.route",
              before: null,
              after: false,
              new: true,
              source,
              message: `New API route '${headEnt.name}' is public (no security)`
            });
          }
        }


      }
    }
  }

  // 2. Removed Entities (only when not truncated)
  if (!isTruncated) {
    for (const [id, baseEnt] of baseEntities.entries()) {
      let removed = !headEntities.has(id);
      if (baseEnt.kind === "api.route") {
        const key = routeKey(baseEnt);
        const headFiles = headRouteFiles.get(key);
        if (headFiles) {
          const file = normPath(baseEnt.source?.file);
          // Duplicate route IDs can shift between files as routes disappear.
          removed = headFiles.size < baseRouteFiles.get(key).size &&
            headSpecFiles.has(file) && !headFiles.has(file);
        }
      }
      if (removed) {
        if (isFromFileWithParseError(baseEnt.source)) {
          // Base or head side that fails to build -> a parseErrors entry, never "everything removed"
          continue;
        }
        if (baseEnt.kind === "db.model") {
          if (renamed.has(baseEnt)) continue;
          const dbTable = baseEnt.attrs?.mappedTable || baseEnt.attrs?.tableName || baseEnt.name;
          events.push({
            type: "db.model_removed",
            entityId: baseEnt.id,
            kind: baseEnt.kind,
            before: baseEnt.name,
            dbTable,
            source: baseEnt.source,
            message: `Database model '${baseEnt.name}' was removed`
          });
        } else if (baseEnt.kind === "db.field") {
          if (renamed.has(baseEnt)) continue;
          // T-107 (B): Prisma relation fields have no column; removing one (e.g. `posts Post[]`)
          // removes no data. The scalar FK (`authorId`) is a normal field and is still reported.
          if (baseEnt.attrs?.relation === true) continue;
          if (baseEnt.attrs?.type && baseModelNames.has(baseEnt.attrs.type)) continue;
          const key = modelKey(baseEnt.attrs?.model, baseEnt);
          if (!removedModelKeys.has(key)) {
            const baseModel = baseModelsByFile.get(key) || baseModelsByName.get(baseEnt.attrs?.model);
            const dbTable = baseModel?.attrs?.mappedTable || baseModel?.attrs?.tableName || baseEnt.attrs?.model;
            const dbColumn = baseEnt.attrs?.mappedColumn || baseEnt.attrs?.columnName || baseEnt.attrs?.name || baseEnt.name;
            events.push({
              type: "db.field_removed",
              entityId: baseEnt.id,
              kind: baseEnt.kind,
              before: `${baseEnt.attrs?.model}.${baseEnt.attrs?.name}`,
              dbTable,
              dbColumn,
              source: baseEnt.source,
              message: `Database field '${baseEnt.attrs?.model}.${baseEnt.attrs?.name}' was removed`
            });
          }
        } else if (baseEnt.kind === "api.route") {
          events.push({
            type: "api.route_removed",
            entityId: baseEnt.id,
            kind: baseEnt.kind,
            before: baseEnt.name,
            source: baseEnt.source,
            message: `API route '${baseEnt.name}' was removed`
          });
        } else if (baseEnt.kind === "gql.field" || baseEnt.kind === "proto.field" || baseEnt.kind === "proto.service" || baseEnt.kind === "proto.package") {
          // Handled by format-specific events
          continue;
        } else {
          events.push({
            type: "entity.removed",
            entityId: baseEnt.id,
            kind: baseEnt.kind,
            before: baseEnt.name,
            source: baseEnt.source,
            message: `${baseEnt.kind} '${baseEnt.name}' was removed`
          });
        }
      }
    }
  }

  // 3. Modified Entities (entities present in both base and head)
  for (const [id, headEnt] of headEntities.entries()) {
    if (!baseEntities.has(id)) continue;
    const baseEnt = baseEntities.get(id);
    const source = headEnt.source || baseEnt.source;

    // Compose Service checks
    if (headEnt.kind === "service") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // service.image_changed
      if (bAttrs.image !== hAttrs.image && (bAttrs.image || hAttrs.image)) {
        events.push({
          type: "service.image_changed",
          entityId: id,
          kind: "service",
          before: bAttrs.image,
          after: hAttrs.image,
          source,
          message: `Service '${headEnt.name}' image changed from '${bAttrs.image}' to '${hAttrs.image}'`
        });
      }

      // service.registry_changed
      if (bAttrs.registry !== hAttrs.registry && (bAttrs.registry || hAttrs.registry)) {
        events.push({
          type: "service.registry_changed",
          entityId: id,
          kind: "service",
          before: bAttrs.registry,
          after: hAttrs.registry,
          source,
          message: `Service '${headEnt.name}' registry changed from '${bAttrs.registry}' to '${hAttrs.registry}'`
        });
      }

      // service.privileged_enabled
      if (!bAttrs.privileged && hAttrs.privileged) {
        events.push({
          type: "service.privileged_enabled",
          entityId: id,
          kind: "service",
          before: false,
          after: true,
          source,
          message: `Service '${headEnt.name}' enabled privileged mode`
        });
      }

      // service.host_network_enabled
      if (!bAttrs.networkModeHost && hAttrs.networkModeHost) {
        events.push({
          type: "service.host_network_enabled",
          entityId: id,
          kind: "service",
          before: false,
          after: true,
          source,
          message: `Service '${headEnt.name}' enabled host network mode`
        });
      }

      // service.docker_socket_mounted
      if (!bAttrs.dockerSocket && hAttrs.dockerSocket) {
        events.push({
          type: "service.docker_socket_mounted",
          entityId: id,
          kind: "service",
          before: false,
          after: true,
          source,
          message: `Service '${headEnt.name}' mounted docker socket`
        });
      }

      // service.host_mount_added
      const bMounts = Array.isArray(bAttrs.hostMounts) ? bAttrs.hostMounts : [];
      const hMounts = Array.isArray(hAttrs.hostMounts) ? hAttrs.hostMounts : [];
      for (const m of hMounts) {
        if (!bMounts.includes(m)) {
          events.push({
            type: "service.host_mount_added",
            entityId: id,
            kind: "service",
            after: m,
            source,
            message: `Service '${headEnt.name}' added host mount '${m}'`
          });
        }
      }

      // service.port_published (new published host port on all interfaces) or compose.port_exposed (loopback -> all interfaces)
      const bPorts = Array.isArray(bAttrs.ports) ? bAttrs.ports : [];
      const hPorts = Array.isArray(hAttrs.ports) ? hAttrs.ports : [];
      for (const hp of hPorts) {
        if (hp && hp.published && hp.bindAll) {
          // T-107 (C): the container-side port may change (e.g. "3180:80" -> "3180:${ALT:-80}")
          // without changing what is published. Match on host/hostIp/protocol only, not container.
          // An unspecified host IP (null) is the all-interfaces binding, so it matches any base
          // binding of the same host port; that is how loopback -> all interfaces is still caught.
          const basePortCandidates = bPorts.filter(
            bp => bp && bp.published && bp.host === hp.host && bp.protocol === hp.protocol
          );
          const matchingBasePort = basePortCandidates.find(
            bp => (bp.hostIp || null) === (hp.hostIp || null)
          ) || basePortCandidates.find(bp => bp.bindAll || hp.bindAll);
          if (matchingBasePort) {
            if (!matchingBasePort.bindAll) {
              events.push({
                type: "compose.port_exposed",
                entityId: id,
                kind: "service",
                before: matchingBasePort,
                after: hp,
                source,
                message: `Service '${headEnt.name}' exposed port ${hp.host}:${hp.container}/${hp.protocol} to all interfaces (previously loopback)`
              });
            }
          } else {
            events.push({
              type: "service.port_published",
              entityId: id,
              kind: "service",
              after: hp,
              source,
              message: `Service '${headEnt.name}' published port ${hp.host}:${hp.container}/${hp.protocol} (all interfaces)`
            });
          }
        }
      }
    }

    // Prisma db.field checks
    if (headEnt.kind === "db.field") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // db.field_type_changed
      if (bAttrs.type !== hAttrs.type) {
        events.push({
          type: "db.field_type_changed",
          entityId: id,
          kind: "db.field",
          before: bAttrs.type,
          after: hAttrs.type,
          source,
          message: `Field '${hAttrs.model}.${hAttrs.name}' type changed from '${bAttrs.type}' to '${hAttrs.type}'`
        });
      }

      // db.field_made_required (optional -> required)
      if (bAttrs.optional && !hAttrs.optional) {
        events.push({
          type: "db.field_made_required",
          entityId: id,
          kind: "db.field",
          before: "optional",
          after: "required",
          source,
          message: `Field '${hAttrs.model}.${hAttrs.name}' was made required (optional -> required)`
        });
      }

      // db.field_unique_added
      if (!bAttrs.unique && hAttrs.unique) {
        events.push({
          type: "db.field_unique_added",
          entityId: id,
          kind: "db.field",
          before: false,
          after: true,
          source,
          message: `Field '${hAttrs.model}.${hAttrs.name}' was made unique`
        });
      }
    }

    // OpenAPI api.route checks
    if (headEnt.kind === "api.route") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // api.param_required_added
      const bParams = Array.isArray(bAttrs.requiredParams) ? bAttrs.requiredParams : [];
      const hParams = Array.isArray(hAttrs.requiredParams) ? hAttrs.requiredParams : [];
      const bParamKeys = Array.isArray(bAttrs.requiredParamKeys) ? bAttrs.requiredParamKeys : null;
      const hParamKeys = Array.isArray(hAttrs.requiredParamKeys) ? hAttrs.requiredParamKeys : null;
      // T-107 (D): a path parameter is part of the route itself ({orgId} in /orgs/{orgId}), so
      // declaring it required is not a new requirement for clients.
      const routePath = String(headEnt.name || "").split(" ").slice(1).join(" ");
      // New facts carry requiredParamKeys ("<in>:<name>"). Older stored facts/snapshots have only
      // requiredParams names; fall back to the name-only comparison for them so they still load and
      // compare without false findings.
      const addedRequiredParams = [];
      if (bParamKeys && hParamKeys) {
        for (const key of hParamKeys) {
          const sep = key.indexOf(":");
          const location = sep === -1 ? "" : key.slice(0, sep);
          const p = sep === -1 ? key : key.slice(sep + 1);
          if (location === "path") continue;
          if (!bParamKeys.includes(key)) addedRequiredParams.push(p);
        }
      } else {
        for (const p of hParams) {
          if (routePath.includes(`{${p}}`)) continue;
          if (!bParams.includes(p)) addedRequiredParams.push(p);
        }
      }
      for (const p of addedRequiredParams) {
        events.push({
          type: "api.param_required_added",
          entityId: id,
          kind: "api.route",
          after: p,
          source,
          message: `API route '${headEnt.name}' added required parameter '${p}'`
        });
      }

      // Legacy snapshots did not record whether the body itself was required.
      if (bAttrs.requestBodyRequired === false && hAttrs.requestBodyRequired === true) {
        events.push({
          type: "api.request_required_added",
          entityId: id,
          kind: "api.route",
          before: false,
          after: true,
          source,
          message: `API route '${headEnt.name}' made its request body required`
        });
      }

      // api.request_required_added
      const bReq = Array.isArray(bAttrs.requestRequired) ? bAttrs.requestRequired : [];
      const hReq = Array.isArray(hAttrs.requestRequired) ? hAttrs.requestRequired : [];
      for (const reqProp of hReq) {
        if (!bReq.includes(reqProp)) {
          events.push({
            type: "api.request_required_added",
            entityId: id,
            kind: "api.route",
            after: reqProp,
            source,
            message: `API route '${headEnt.name}' added required request body property '${reqProp}'`
          });
        }
      }

      requestLimitDiff.compare(baseEnt, headEnt, id, source);

      // api.security_removed
      if (bAttrs.security && !hAttrs.security) {
        events.push({
          type: "api.security_removed",
          entityId: id,
          kind: "api.route",
          before: true,
          after: false,
          source,
          message: `API route '${headEnt.name}' removed security`
        });
      }
    }

    // Kubernetes Container checks
    if (headEnt.kind === "k8s.container") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // k8s.privileged_enabled
      if (!bAttrs.privileged && hAttrs.privileged) {
        events.push({
          type: "k8s.privileged_enabled",
          entityId: id,
          kind: "k8s.container",
          before: false,
          after: true,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' enabled privileged mode`
        });
      }

      // k8s.privilege_escalation_allowed
      if (!bAttrs.allowPrivilegeEscalation && hAttrs.allowPrivilegeEscalation) {
        events.push({
          type: "k8s.privilege_escalation_allowed",
          entityId: id,
          kind: "k8s.container",
          before: false,
          after: true,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' allowed privilege escalation`
        });
      }

      // k8s.run_as_root (runAsNonRoot false or runAsUser 0 newly set, or was non-root and is no longer)
      const wasNonRoot = runAsRootState(bAttrs) === null;
      const headRoot = runAsRootState(hAttrs);
      const runAsRootNewlySet = headRoot && (
        wasNonRoot ||
        (bAttrs.runAsNonRoot === true && hAttrs.runAsNonRoot === false) ||
        (bAttrs.runAsUser !== 0 && hAttrs.runAsUser === 0));
      if (runAsRootNewlySet) {
        const text = headRoot.after === "runAsNonRoot: not set" ? "no longer sets runAsNonRoot (the image's user, often root, applies)" : headRoot.text;
        events.push({
          type: "k8s.run_as_root",
          entityId: id,
          kind: "k8s.container",
          before: bAttrs.runAsUser === 0 ? "root" : (wasNonRoot ? "non-root" : "default"),
          after: headRoot.after,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' ${text}`
        });
      }

      // k8s.host_network_enabled
      if (!bAttrs.hostNetwork && hAttrs.hostNetwork) {
        events.push({
          type: "k8s.host_network_enabled",
          entityId: id,
          kind: "k8s.container",
          before: false,
          after: true,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host network`
        });
      }

      // k8s.host_pid_enabled
      if (!bAttrs.hostPID && hAttrs.hostPID) {
        events.push({
          type: "k8s.host_pid_enabled",
          entityId: id,
          kind: "k8s.container",
          before: false,
          after: true,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host PID`
        });
      }

      // k8s.host_ipc_enabled
      if (!bAttrs.hostIPC && hAttrs.hostIPC) {
        events.push({
          type: "k8s.host_ipc_enabled",
          entityId: id,
          kind: "k8s.container",
          before: false,
          after: true,
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' enabled host IPC`
        });
      }

      // k8s.host_path_added
      const bMounts = Array.isArray(bAttrs.hostPathMounts) ? bAttrs.hostPathMounts : [];
      const hMounts = Array.isArray(hAttrs.hostPathMounts) ? hAttrs.hostPathMounts : [];
      for (const m of hMounts) {
        if (!bMounts.includes(m)) {
          events.push({
            type: "k8s.host_path_added",
            entityId: id,
            kind: "k8s.container",
            after: m,
            source,
            message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' added hostPath mount '${m}'`
          });
        }
      }

      // k8s.capability_added
      const bCaps = Array.isArray(bAttrs.capAdd) ? bAttrs.capAdd : [];
      const hCaps = Array.isArray(hAttrs.capAdd) ? hAttrs.capAdd : [];
      for (const c of hCaps) {
        if (!bCaps.includes(c)) {
          events.push({
            type: "k8s.capability_added",
            entityId: id,
            kind: "k8s.container",
            after: c,
            source,
            message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' added capability '${c}'`
          });
        }
      }

      // k8s.limits_removed (had a limit, now none)
      const hadLimitInBase = bAttrs.hasCpuLimit || bAttrs.hasMemoryLimit;
      const hasLimitInHead = hAttrs.hasCpuLimit || hAttrs.hasMemoryLimit;
      if (hadLimitInBase && !hasLimitInHead) {
        events.push({
          type: "k8s.limits_removed",
          entityId: id,
          kind: "k8s.container",
          source,
          message: `Container '${headEnt.name}' in workload '${hAttrs.workload}' removed all resource limits`
        });
      }

      // k8s.image_changed
      if (bAttrs.image !== hAttrs.image && (bAttrs.image || hAttrs.image)) {
        events.push({
          type: "k8s.image_changed",
          entityId: id,
          kind: "k8s.container",
          before: bAttrs.image,
          after: hAttrs.image,
          source,
          message: `Container '${headEnt.name}' image changed from '${bAttrs.image}' to '${hAttrs.image}'`
        });
      }

      // k8s.registry_changed
      if (bAttrs.registry !== hAttrs.registry && (bAttrs.registry || hAttrs.registry)) {
        events.push({
          type: "k8s.registry_changed",
          entityId: id,
          kind: "k8s.container",
          before: bAttrs.registry,
          after: hAttrs.registry,
          source,
          message: `Container '${headEnt.name}' registry changed from '${bAttrs.registry}' to '${hAttrs.registry}'`
        });
      }
    }

    // Kubernetes Service checks
    if (headEnt.kind === "k8s.service") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // k8s.service_exposed (type becomes LoadBalancer or NodePort)
      if (bAttrs.type !== "LoadBalancer" && bAttrs.type !== "NodePort" && (hAttrs.type === "LoadBalancer" || hAttrs.type === "NodePort")) {
        events.push({
          type: "k8s.service_exposed",
          entityId: id,
          kind: "k8s.service",
          before: bAttrs.type || "ClusterIP",
          after: hAttrs.type,
          source,
          message: `Service '${headEnt.name}' exposed as ${hAttrs.type}`
        });
      }
    }

    // Kubernetes Ingress checks
    if (headEnt.kind === "k8s.ingress") {
      const bAttrs = baseEnt.attrs || {};
      const hAttrs = headEnt.attrs || {};

      // k8s.ingress_host_added
      const bHosts = Array.isArray(bAttrs.hosts) ? bAttrs.hosts : [];
      const hHosts = Array.isArray(hAttrs.hosts) ? hAttrs.hosts : [];
      for (const h of hHosts) {
        if (!bHosts.includes(h)) {
          events.push({
            type: "k8s.ingress_host_added",
            entityId: id,
            kind: "k8s.ingress",
            after: h,
            source,
            message: `Ingress '${headEnt.name}' added host '${h}'`
          });
        }
      }

      // k8s.ingress_tls_removed
      if (bAttrs.tls && !hAttrs.tls) {
        events.push({
          type: "k8s.ingress_tls_removed",
          entityId: id,
          kind: "k8s.ingress",
          before: true,
          after: false,
          source,
          message: `Ingress '${headEnt.name}' removed TLS configuration`
        });
      }
    }
  }
}

export function diffFacts(base = {}, head = {}) {
  const isTruncated = Boolean(base?.truncated || head?.truncated);
  const events = [];

  const baseList = base?.entities || [];
  const headList = head?.entities || [];
  const baseEntities = new Map(baseList.map(e => [e.id, e]));
  const headEntities = new Map(headList.map(e => [e.id, e]));

  // Collect parse errors from base or head
  const allParseErrors = [...(base?.parseErrors || []), ...(head?.parseErrors || [])];
  const failedFiles = new Set(allParseErrors.map(e => normPath(e.file || e.path)).filter(Boolean));
  const failedGraphQLDirs = new Set([...failedFiles].filter(isGraphQLFile).map(directory));
  const failedSqlDirs = new Set([...failedFiles].filter(file => isSqlMigrationCandidate(file)).map(directory));

  const baseParseErrors = base?.parseErrors || [];
  const headParseErrors = head?.parseErrors || [];
  const baseSources = base?.sources || [];

  const baseSourcesMap = new Map(baseSources.map(s => [normPath(s.path), s]));
  const baseParseErrorsMap = new Map(baseParseErrors.map(e => [normPath(e.file || e.path), e]));

  for (const hErr of headParseErrors) {
    const fPath = hErr.file || hErr.path;
    const normF = normPath(fPath);
    const errSource = { file: fPath, line: hErr.line || 1 };
    const errDetail = hErr.error || hErr.message || "Parse error";

    if (baseParseErrorsMap.has(normF)) {
      events.push({
        type: "parse.error_unchanged",
        entityId: `file:${fPath}`,
        kind: "file",
        source: errSource,
        before: baseParseErrorsMap.get(normF)?.error || baseParseErrorsMap.get(normF)?.message,
        after: errDetail,
        error: errDetail,
        message: `File '${fPath}' failed to parse in both base and head: ${errDetail}`
      });
    } else if (baseSourcesMap.has(normF)) {
      events.push({
        type: "parse.error_head",
        entityId: `file:${fPath}`,
        kind: "file",
        source: errSource,
        after: errDetail,
        error: errDetail,
        message: `File '${fPath}' parsed in base but failed to parse in head: ${errDetail}`
      });
    } else {
      events.push({
        type: "parse.error_new_file",
        entityId: `file:${fPath}`,
        kind: "file",
        source: errSource,
        after: errDetail,
        error: errDetail,
        message: `New file '${fPath}' failed to parse: ${errDetail}`
      });
    }
  }

  function isFromFileWithParseError(source) {
    const file = normPath(source?.file);
    if (!file) return false;
    return failedFiles.has(file) ||
      (isGraphQLFile(file) && failedGraphQLDirs.has(directory(file))) ||
      (failedSqlDirs.has(directory(file)) && isSqlMigrationCandidate(file));
  }

  const layers = entityLayers(baseList, headList, baseEntities, headEntities);
  const { renamed, removedModelKeys } = isTruncated
    ? { renamed: new Set(), removedModelKeys: new Set() }
    : detectPrismaRenames(layers, headList, events);

  // Model types and route paths can be declared in other files or layers.
  const baseModelNames = new Set();
  const baseModelsByName = new Map();
  const baseModelsByFile = new Map();
  for (const baseEnt of baseList) {
    if (baseEnt.kind === "db.model") {
      baseModelNames.add(baseEnt.name);
      baseModelsByName.set(baseEnt.name, baseEnt);
      baseModelsByFile.set(modelKey(baseEnt.name, baseEnt), baseEnt);
    }
  }

  const baseRouteFiles = indexRouteFiles(baseList);
  const headRouteFiles = indexRouteFiles(headList);
  const headSpecFiles = new Set((head?.sources || []).filter(s => s.kind === "API").map(s => normPath(s.path)));

  const requestLimitDiff = createRequestLimitDiff(events);
  for (const { base: baseLayer, head: headLayer } of layers) {
    diffEntityLayer(baseLayer, headLayer, {
      events, isTruncated, isFromFileWithParseError, renamed, removedModelKeys,
      baseModelNames, baseModelsByName, baseModelsByFile, baseRouteFiles, headRouteFiles, headSpecFiles, requestLimitDiff
    });
  }

  requestLimitDiff.finish();
  reportIncompleteRequestLimits(baseSources, head?.sources || [], events);

  // 4. Relations: service.dependency_added & service.dependency_removed
  const baseDepsByService = new Map();
  for (const r of base?.relations || []) {
    if (r.kind === "service.depends_on") {
      if (!baseDepsByService.has(r.from)) baseDepsByService.set(r.from, new Set());
      baseDepsByService.get(r.from).add(r.to);
    }
  }

  const headDepsByService = new Map();
  for (const r of head?.relations || []) {
    if (r.kind === "service.depends_on") {
      if (!headDepsByService.has(r.from)) headDepsByService.set(r.from, new Set());
      headDepsByService.get(r.from).add(r.to);
    }
  }

  // Check added dependencies
  for (const [sName, hDeps] of headDepsByService.entries()) {
    const bDeps = baseDepsByService.get(sName) || new Set();
    const serviceId = `service:${sName}`;
    const source = headEntities.get(serviceId)?.source;
    for (const dep of hDeps) {
      if (!bDeps.has(dep)) {
        events.push({
          type: "service.dependency_added",
          entityId: serviceId,
          kind: "service",
          after: dep,
          source,
          message: `Service '${sName}' added dependency on '${dep}'`
        });
      }
    }
  }

  // Check removed dependencies
  for (const [sName, bDeps] of baseDepsByService.entries()) {
    const hDeps = headDepsByService.get(sName) || new Set();
    const serviceId = `service:${sName}`;
    const source = headEntities.get(serviceId)?.source || baseEntities.get(serviceId)?.source;
    for (const dep of bDeps) {
      if (!hDeps.has(dep)) {
        events.push({
          type: "service.dependency_removed",
          entityId: serviceId,
          kind: "service",
          before: dep,
          source,
          message: `Service '${sName}' removed dependency on '${dep}'`
        });
      }
    }
  }

  // An unreadable migration is still present. Exclude it from history deletion and rename detection.
  const sqlBase = failedSqlDirs.size ? {
    ...base,
    sources: baseSources.filter(source => !failedFiles.has(normPath(source.path)))
  } : base;
  diffSqlFacts(sqlBase, head, events, isTruncated);
  // Replay can lose columns attributed to later migrations. Keep explicit DROP statements visible.
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "db.field_removed" && event.kind === "db.column" && isFromFileWithParseError(event.source)) {
      events.splice(i, 1);
    }
  }

  // Read failures can leave a partial schema or no schema for a directory.
  function withUnreadableGraphQL(facts, parseErrors) {
    const dirs = new Set(parseErrors.map(e => normPath(e.file || e.path)).filter(isGraphQLFile).map(directory));
    if (!dirs.size) return facts;
    const schemas = (facts?._graphqlSchemas || []).filter(schema => !dirs.has(schema.dir));
    return { ...facts, _graphqlSchemas: [...schemas, ...Array.from(dirs, dir => ({ dir, schema: null }))] };
  }
  const gqlEvents = diffGraphQL(
    withUnreadableGraphQL(base, baseParseErrors), withUnreadableGraphQL(head, headParseErrors),
    baseEntities, headEntities
  );
  events.push(...gqlEvents);

  // 6. Protobuf events
  const protoEvents = diffProto(base, head, baseEntities, headEntities);
  events.push(...protoEvents);

  // 7. Terraform plan events
  diffTerraformFacts(base, head, events, isTruncated);

  // An added entity is judged only on its risk attributes; "changed" events need a before value
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].new && CHANGE_ONLY_EVENTS.includes(events[i].type)) events.splice(i, 1);
  }

  // Summary
  const eventsByType = {};
  for (const e of events) {
    eventsByType[e.type] = (eventsByType[e.type] || 0) + 1;
  }

  const summary = {
    totalEvents: events.length,
    eventsByType,
    truncated: isTruncated
  };

  const result = {
    events,
    summary
  };

  if (allParseErrors.length > 0) {
    result.parseErrors = allParseErrors;
  }

  return result;
}
