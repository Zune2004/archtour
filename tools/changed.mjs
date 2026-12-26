import { getMigrationDirs } from "./settings.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractFacts } from "./facts.mjs";
import { isCandidateFile, isCandidateSource, shouldSkipDir, DEFAULT_TEST_DIR_NAMES, contentHash, unreadableContentReason, skippedSource, classifyDiscoveredSource } from "./scan.mjs";
import { isSqlMigrationCandidate, splitSqlStatements } from "./facts-sql.mjs";
import { isGraphQLFile } from "./facts-graphql.mjs";
import YAML from "yaml";
import { computeBlobSha, FactsCache } from "./facts-cache.mjs";
import { diffFacts } from "./facts-diff.mjs";
import { loadRules, evaluateRules } from "./rules.mjs";
import { renderChart } from "./helm-render.mjs";

const execFileAsync = promisify(execFile);

/**
 * Checks whether a directory is inside a Git repository.
 */
export async function isInsideGitRepo(dir = ".") {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: path.resolve(dir),
      encoding: "utf8"
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Gets the top-level root directory of the Git repository.
 */
export async function getGitRoot(dir = ".") {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: path.resolve(dir),
      encoding: "utf8"
    });
    return path.resolve(stdout.trim());
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Resolves the merge-base between <ref> and HEAD.
 * Falls back to resolving <ref> directly if merge-base fails.
 */
export async function getMergeBase(repoDir, ref) {
  try {
    const { stdout } = await execFileAsync("git", ["merge-base", ref, "HEAD"], {
      cwd: repoDir,
      encoding: "utf8"
    });
    const mb = stdout.trim();
    if (mb) return mb;
  } catch {}

  const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: repoDir,
    encoding: "utf8"
  });
  return stdout.trim();
}

function parseRawDiffZ(stdout, renames, modes) {
  const files = [];
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) break;
    const [before, after, , , kind] = status.slice(1).split(" ");
    const statusCode = kind[0];
    if (statusCode === "R" || statusCode === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath && newPath) {
        const normOld = oldPath.replace(/\\/g, "/");
        const normNew = newPath.replace(/\\/g, "/");
        if (statusCode === "R") {
          renames.set(normNew, normOld);
        }
        modes.set(normNew, { before, after });
        files.push(normNew);
      }
    } else {
      const p = tokens[i++];
      if (p) {
        const file = p.replace(/\\/g, "/");
        modes.set(file, { before, after });
        files.push(file);
      }
    }
  }
  return files;
}

/**
 * Lists files changed between mergeBase and HEAD.
 * Uses `git diff -M --raw -z <mergebase> HEAD` (+ untracked if opts.includeUntracked).
 */
export async function getChangedFiles(repoDir, mergeBase, opts = {}) {
  const renames = opts.renames instanceof Map ? opts.renames : new Map();
  // opts.headRef reads the head side from a commit instead of the working tree.
  const headRev = opts.headRef || "HEAD";

  const diffOutput = await execFileAsync("git", ["diff", "-M", "--raw", "-z", "--ignore-submodules=none", mergeBase, headRev], {
    cwd: repoDir,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024
  });
  const committedModes = new Map();
  const workingModes = new Map();
  const files = parseRawDiffZ(diffOutput.stdout, renames, committedModes);

  if (opts.headRef) {
    const unique = Array.from(new Set(files.map(p => p.replace(/\\/g, "/"))));
    unique.renames = renames;
    unique.committedModes = committedModes;
    unique.workingModes = workingModes;
    return unique;
  }

  if (opts.includeUntracked) {
    try {
      const untrackedOutput = await execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
        cwd: repoDir,
        encoding: "utf8",
        maxBuffer: 50 * 1024 * 1024
      });
      const untracked = untrackedOutput.stdout.split("\0").filter(Boolean);
      files.push(...untracked.map(p => p.replace(/\\/g, "/")));
    } catch {}
  }

  // Also include any uncommitted working tree modifications
  try {
    const wtDiff = await execFileAsync("git", ["diff", "-M", "--raw", "-z", "--ignore-submodules=none", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024
    });
    const wtFiles = parseRawDiffZ(wtDiff.stdout, renames, workingModes);
    files.push(...wtFiles);
  } catch {}

  const unique = Array.from(new Set(files.map(p => p.replace(/\\/g, "/"))));
  unique.renames = renames;
  unique.committedModes = committedModes;
  unique.workingModes = workingModes;
  return unique;
}

// Repo-relative file paths under `dir` at `ref` (recursive). Empty list when the directory is missing at that ref.
async function listFilesAtRef(repoDir, ref, dir) {
  try {
    const lsArgs = ["ls-tree", "-r", "--name-only", "-z", ref];
    if (dir && dir !== ".") lsArgs.push("--", dir);
    // A whole-repo listing of a big monorepo is many MB; the 1 MB default made it fail and look like "no files".
    const { stdout } = await execFileAsync("git", lsArgs, { cwd: repoDir, encoding: "utf8", maxBuffer: 200 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean).map(f => f.replace(/\\/g, "/"));
  } catch {
    return [];
  }
}

// True when `relPath` exists (file or directory) at `ref`.
async function pathExistsAtRef(repoDir, ref, relPath) {
  try {
    await execFileAsync("git", ["cat-file", "-e", `${ref}:${relPath}`], { cwd: repoDir, encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Expands candidates for formats requiring directory-level cumulative replay (SQL migrations)
 * or directory-level SDL schema composition (GraphQL).
 */
export async function expandDirectoryCandidates(repoDir, mergeBase, candidatePaths, opts = {}) {
  const resultPaths = new Set(candidatePaths);

  const sqlDirs = new Set();
  const graphqlDirs = new Set();
  const prismaDirs = new Set();

  for (const p of candidatePaths) {
    const filename = p.split("/").pop();
    if (isSqlMigrationCandidate(p, path.join(repoDir, p), filename)) {
      const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
      sqlDirs.add(dir);
    }
    if (opts.renames && opts.renames.has(p)) {
      const oldP = opts.renames.get(p);
      const oldFilename = oldP.split("/").pop();
      if (isSqlMigrationCandidate(oldP, path.join(repoDir, oldP), oldFilename)) {
        const oldDir = oldP.includes("/") ? oldP.slice(0, oldP.lastIndexOf("/")) : ".";
        sqlDirs.add(oldDir);
      }
    }
    if (isGraphQLFile(p)) {
      const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
      graphqlDirs.add(dir);
    }
    // T-107b: Prisma may split the schema into prisma/schema/*.prisma. A field's type can be a model declared in a
    // sibling file, so every .prisma file in the same directory must be parsed to know the model names.
    if (/\.prisma$/i.test(p)) {
      const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".";
      prismaDirs.add(dir);
    }
  }

  // 1. SQL Migration directories: find all migration files in each directory on base and head
  for (const dir of sqlDirs) {
    // Base: git ls-tree
    try {
      const lsArgs = ["ls-tree", "-r", "--name-only", "-z", mergeBase];
      if (dir !== ".") lsArgs.push("--", dir);
      const { stdout } = await execFileAsync("git", lsArgs, { cwd: repoDir, encoding: "utf8" });
      for (const f of stdout.split("\0").filter(Boolean)) {
        const norm = f.replace(/\\/g, "/");
        const fname = norm.split("/").pop();
        if (isCandidateSource(norm, opts) && isSqlMigrationCandidate(norm, norm, fname)) {
          resultPaths.add(norm);
        }
      }
    } catch {}

    // Head: git at headRef, or disk for the working tree
    const diskDir = dir === "." ? repoDir : path.join(repoDir, dir);
    if (opts.headRef) {
      for (const relP of await listFilesAtRef(repoDir, opts.headRef, dir)) {
        const relDir = relP.includes("/") ? relP.slice(0, relP.lastIndexOf("/")) : ".";
        if (relDir !== dir) continue;
        if (isCandidateSource(relP, opts) && isSqlMigrationCandidate(relP, relP, relP.split("/").pop())) {
          resultPaths.add(relP);
        }
      }
    } else if (fs.existsSync(diskDir)) {
      try {
        const entries = fs.readdirSync(diskDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile()) {
            const relP = (dir === "." ? entry.name : `${dir}/${entry.name}`).replace(/\\/g, "/");
            const fullP = path.join(diskDir, entry.name);
            if (isCandidateSource(relP, opts) && isSqlMigrationCandidate(relP, fullP, entry.name)) {
              resultPaths.add(relP);
            }
          }
        }
      } catch {}
    }
  }

  // Numbered migration folders share a schema. Named dialects generally do not. Prisma's <name>/migration.sql layout is
  // unambiguous, so there the folder names may be anything.
  const roots = new Set();
  const prismaRoots = new Set();
  for (const p of [...candidatePaths, ...candidatePaths.map(c => opts.renames?.get(c)).filter(Boolean)]) {
    const root = /^((?:.*\/)?migrations)\/[^/]+\/migration\.sql$/.exec(p)?.[1];
    if (root) { prismaRoots.add(root); roots.add(root); }
  }
  for (const dir of sqlDirs) {
    const slash = dir.lastIndexOf("/");
    if (slash < 0 || !/^\d/.test(dir.slice(slash + 1))) continue;
    const root = dir.slice(0, slash);
    if (/(^|\/)migrations?$/i.test(root) || getMigrationDirs().includes(root)) roots.add(root);
  }
  for (const root of roots) {
    const folders = new Set();
    const files = new Set();
    function collect(rel) {
      const parts = rel.slice(root.length + 1).split("/");
      if (parts.length < 2) return;
      folders.add(parts[0]);
      if (parts.length === 2 && isSqlMigrationCandidate(rel, rel, parts[1]) && isCandidateSource(rel, opts)) {
        files.add(rel);
      }
    }
    for (const rel of await listFilesAtRef(repoDir, mergeBase, root)) collect(rel);
    if (opts.headRef) {
      for (const rel of await listFilesAtRef(repoDir, opts.headRef, root)) collect(rel);
    } else {
      const diskRoot = path.join(repoDir, root);
      if (fs.existsSync(diskRoot) && fs.statSync(diskRoot).isDirectory()) {
        for (const folder of fs.readdirSync(diskRoot, { withFileTypes: true })) {
          if (!folder.isDirectory()) continue;
          folders.add(folder.name);
          for (const file of fs.readdirSync(path.join(diskRoot, folder.name), { withFileTypes: true })) {
            if (file.isFile()) collect(`${root}/${folder.name}/${file.name}`);
          }
        }
      }
    }
    const numbered = [...folders].filter(name => /^\d/.test(name)).length * 2 >= folders.size;
    for (const file of files) {
      if (numbered || (prismaRoots.has(root) && file.endsWith("/migration.sql"))) resultPaths.add(file);
    }
  }

  // 2. GraphQL directories
  for (const dir of graphqlDirs) {
    // Base: git ls-tree
    try {
      const lsArgs = ["ls-tree", "-r", "--name-only", "-z", mergeBase];
      if (dir !== ".") lsArgs.push("--", dir);
      const { stdout } = await execFileAsync("git", lsArgs, { cwd: repoDir, encoding: "utf8" });
      for (const f of stdout.split("\0").filter(Boolean)) {
        const norm = f.replace(/\\/g, "/");
        if (isCandidateSource(norm, opts) && isGraphQLFile(norm)) {
          resultPaths.add(norm);
        }
      }
    } catch {}

    // Head: git at headRef, or disk for the working tree
    const diskDir = dir === "." ? repoDir : path.join(repoDir, dir);
    if (opts.headRef) {
      for (const relP of await listFilesAtRef(repoDir, opts.headRef, dir)) {
        const relDir = relP.includes("/") ? relP.slice(0, relP.lastIndexOf("/")) : ".";
        if (relDir !== dir) continue;
        if (isCandidateSource(relP, opts) && isGraphQLFile(relP)) {
          resultPaths.add(relP);
        }
      }
    } else if (fs.existsSync(diskDir)) {
      try {
        const entries = fs.readdirSync(diskDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile()) {
            const relP = (dir === "." ? entry.name : `${dir}/${entry.name}`).replace(/\\/g, "/");
            if (isCandidateSource(relP, opts) && isGraphQLFile(relP)) {
              resultPaths.add(relP);
            }
          }
        }
      } catch {}
    }
  }

  // 3. Prisma schema directories (prismaSchemaFolder): same-directory sibling .prisma files only
  for (const dir of prismaDirs) {
    // Base: git ls-tree
    try {
      const lsArgs = ["ls-tree", "-r", "--name-only", "-z", mergeBase];
      if (dir !== ".") lsArgs.push("--", dir);
      const { stdout } = await execFileAsync("git", lsArgs, { cwd: repoDir, encoding: "utf8" });
      for (const f of stdout.split("\0").filter(Boolean)) {
        const norm = f.replace(/\\/g, "/");
        const normDir = norm.includes("/") ? norm.slice(0, norm.lastIndexOf("/")) : ".";
        if (normDir === dir && isCandidateSource(norm, opts) && /\.prisma$/i.test(norm)) {
          resultPaths.add(norm);
        }
      }
    } catch {}

    // Head: git at headRef, or disk for the working tree
    const diskDir = dir === "." ? repoDir : path.join(repoDir, dir);
    if (opts.headRef) {
      for (const relP of await listFilesAtRef(repoDir, opts.headRef, dir)) {
        const relDir = relP.includes("/") ? relP.slice(0, relP.lastIndexOf("/")) : ".";
        if (relDir !== dir) continue;
        if (isCandidateSource(relP, opts) && /\.prisma$/i.test(relP.split("/").pop())) {
          resultPaths.add(relP);
        }
      }
    } else if (fs.existsSync(diskDir)) {
      try {
        const entries = fs.readdirSync(diskDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile()) {
            const relP = (dir === "." ? entry.name : `${dir}/${entry.name}`).replace(/\\/g, "/");
            if (isCandidateSource(relP, opts) && /\.prisma$/i.test(entry.name)) {
              resultPaths.add(relP);
            }
          }
        }
      } catch {}
    }
  }

  return Array.from(resultPaths).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
  );
}

/**
 * Extracts facts for a set of candidate files with cache support.
 * Standalone files (Prisma, Compose, OpenAPI, K8s, Proto) are cached per blob SHA and path.
 * SQL migrations and GraphQL are parsed per directory.
 */
export async function extractFactsWithCache(files, cache = null, opts = {}) {
  const entities = [];
  const relations = [];
  const sources = [];
  const errors = [];
  const parseErrors = [];
  const skipped = [];
  const graphqlSchemas = [];
  let pairedRollbacks = null;

  const standaloneFiles = [];
  const sqlFiles = [];
  const graphqlFilesByDir = new Map();

  for (const f of files) {
    if (f.error) {
      const errEntry = { file: f.path, path: f.path, line: 1, error: f.error, message: f.error };
      errors.push(errEntry);
      parseErrors.push(errEntry);
      continue;
    }
    const filename = f.path.split("/").pop();
    if (isSqlMigrationCandidate(f.path, f.fullPath, filename)) {
      sqlFiles.push(f);
    } else if (isGraphQLFile(f.path)) {
      const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : ".";
      if (!graphqlFilesByDir.has(dir)) graphqlFilesByDir.set(dir, []);
      graphqlFilesByDir.get(dir).push(f);
    } else {
      standaloneFiles.push(f);
    }
  }

  // 1. Standalone candidate files
  for (const f of standaloneFiles) {
    let facts = null;
    // Rendered Helm output and templates with a render-failure reason depend on more than the blob: never cached.
    const cacheable = cache && f.sha && !f.rendered && !f.helmSkipReason;
    if (cacheable) {
      facts = cache.get(f.sha, f.path);
    }
    if (!facts) {
      facts = extractFacts([f], opts);
      if (cacheable) {
        cache.set(f.sha, facts, f.path);
      }
    }
    entities.push(...(facts.entities || []));
    relations.push(...(facts.relations || []));
    sources.push(...(facts.sources || []));
    errors.push(...(facts.errors || []));
    if (facts.parseErrors) parseErrors.push(...facts.parseErrors);
    // Skipped files (size cap, Helm templates) must reach the rule evaluator in --changed-from mode too, or a new
    // manifest skipped as a Helm template passes silently.
    if (facts.skipped) skipped.push(...facts.skipped);
  }

  // 2. Cumulative SQL migration files
  if (sqlFiles.length > 0) {
    sqlFiles.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    const sqlRes = extractFacts(sqlFiles, opts);
    pairedRollbacks = sqlRes._pairedRollbacks;
    entities.push(...(sqlRes.entities || []));
    relations.push(...(sqlRes.relations || []));
    sources.push(...(sqlRes.sources || []));
    errors.push(...(sqlRes.errors || []));
    if (sqlRes.parseErrors) parseErrors.push(...sqlRes.parseErrors);
    if (sqlRes.skipped) skipped.push(...sqlRes.skipped);
  }

  // 3. GraphQL schema files
  for (const [dir, gFiles] of graphqlFilesByDir.entries()) {
    gFiles.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    const gRes = extractFacts(gFiles, opts);
    entities.push(...(gRes.entities || []));
    relations.push(...(gRes.relations || []));
    sources.push(...(gRes.sources || []));
    errors.push(...(gRes.errors || []));
    if (gRes.parseErrors) parseErrors.push(...gRes.parseErrors);
    if (gRes.skipped) skipped.push(...gRes.skipped);
    if (gRes._graphqlSchemas) graphqlSchemas.push(...gRes._graphqlSchemas);
  }

  return {
    entities,
    relations,
    sources,
    errors,
    parseErrors,
    skipped,
    _graphqlSchemas: graphqlSchemas,
    _pairedRollbacks: pairedRollbacks
  };
}

/**
 * Reads multiple git objects using a single `git cat-file --batch` process.
 * queries: array of `<rev>:<path>` strings.
 * Returns Map of query -> { sha, size, content, buffer } | null (null when missing).
 */
export async function batchCatFile(repoDir, queries) {
  if (!queries || queries.length === 0) return new Map();

  // De-duplicate first: results are keyed by query, so the same query twice would collapse into one answer while the
  // integrity check below counts answers, not requests.
  const uniqueQueries = Array.from(new Set(queries));

  // Split queries into two groups: paths whose git object reference contains no newline/CR
  // (safe for line-based cat-file --batch) and paths that contain them (must use per-file fallback).
  const safeQueries = [];
  const problemQueries = [];
  for (const q of uniqueQueries) {
    const colonIdx = q.indexOf(":");
    const pathPart = colonIdx === -1 ? q : q.slice(colonIdx + 1);
    if (pathPart.includes("\n") || pathPart.includes("\r")) {
      problemQueries.push(q);
    } else {
      safeQueries.push(q);
    }
  }

  const results = new Map();

  // Read the safe batch first. Every requested query must come back with an answer (an entry, possibly null for a
  // path that is missing in that revision). No answer means the batch was misaligned and every later answer may
  // belong to another file, which would silently turn a changed migration into a new one.
  if (safeQueries.length > 0) {
    const batchResults = await batchCatFileSafe(repoDir, safeQueries);
    for (const q of safeQueries) {
      if (!batchResults.has(q)) {
        throw new Error(`git cat-file --batch returned no entry for "${q}" (read ${batchResults.size} of ${safeQueries.length} requested objects)`);
      }
      results.set(q, batchResults.get(q));
    }
  }

  // Read problem paths with the per-file fallback: git show <rev>:<path> with the path as one argv element.
  for (const q of problemQueries) {
    try {
      const { stdout } = await execFileAsync("git", ["show", q], {
        cwd: repoDir,
        encoding: "buffer",
        maxBuffer: 100 * 1024 * 1024
      });
      const content = stdout.toString("utf8").replace(/^\uFEFF/, "");
      const sha = computeBlobSha(stdout);
      results.set(q, { sha, size: stdout.length, buffer: stdout, content });
    } catch (err) {
      const msg = String(err.message || err.stderr || "");
      if (msg.includes("not found") || msg.includes("does not exist") || msg.includes("but not in") || msg.includes("unknown revision") || msg.includes("bad object")) {
        results.set(q, null);
      } else {
        throw new Error(`git show ${q} failed: ${msg}`);
      }
    }
  }

  // Fail closed: the number of answers must equal the number of distinct objects requested.
  if (results.size !== uniqueQueries.length) {
    throw new Error(`git cat-file batch integrity failure: read ${results.size} of ${uniqueQueries.length} requested objects`);
  }

  return results;
}

/**
 * Parses the stdout of `git cat-file --batch` for the given queries.
 * Throws when the stream does not contain exactly one answer per query: an answer that belongs to another file would
 * otherwise be trusted, turning a changed applied migration into a new one.
 */
export function parseCatFileBatchOutput(queries, fullBuf) {
  const results = new Map();
  let offset = 0;

  for (const query of queries) {
    if (offset >= fullBuf.length) {
      throw new Error(`git cat-file --batch returned ${results.size} objects for ${queries.length} requested (stream ended early)`);
    }

    const nlIdx = fullBuf.indexOf(0x0A, offset);
    if (nlIdx === -1) {
      throw new Error(`git cat-file --batch returned ${results.size} objects for ${queries.length} requested (truncated header)`);
    }

    const header = fullBuf.toString("utf8", offset, nlIdx);
    if (header.endsWith(" missing")) {
      results.set(query, null);
      offset = nlIdx + 1;
    } else {
      const parts = header.split(" ");
      const sha = parts[0];
      const size = parseInt(parts[2], 10);
      const start = nlIdx + 1;
      const end = start + size;
      if (!sha || !Number.isInteger(size) || end > fullBuf.length) {
        throw new Error(`git cat-file --batch returned a malformed answer for "${query}"`);
      }
      const contentBuf = fullBuf.subarray(start, end);
      results.set(query, {
        sha,
        size,
        buffer: contentBuf,
        content: contentBuf.toString("utf8").replace(/^\uFEFF/, "")
      });
      offset = end + 1; // skip trailing \n
    }
  }

  if (results.size !== queries.length) {
    throw new Error(`git cat-file --batch returned ${results.size} objects for ${queries.length} requested`);
  }
  if (offset < fullBuf.length) {
    throw new Error(`git cat-file --batch returned more answers than requested (${queries.length} requested)`);
  }

  return results;
}

/**
 * Reads multiple git objects using a single `git cat-file --batch` process.
 * queries: array of `<rev>:<path>` strings that are known to contain no `\n` or `\r` in the path part.
 * Returns Map of query -> { sha, size, content, buffer } | null (null when missing).
 * Rejects when the process does not return exactly one answer per requested object.
 */
export async function batchCatFileSafe(repoDir, queries) {
  if (!queries || queries.length === 0) return new Map();

  // One line of stdin per query: duplicates would produce two answers but only one map entry.
  const uniqueQueries = Array.from(new Set(queries));

  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], {
      cwd: repoDir,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout.on("data", chunk => stdoutChunks.push(chunk));
    child.stderr.on("data", chunk => stderrChunks.push(chunk));

    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0 && stdoutChunks.length === 0) {
        const err = Buffer.concat(stderrChunks).toString("utf8");
        return reject(new Error(`git cat-file --batch exited with code ${code}: ${err}`));
      }

      const fullBuf = Buffer.concat(stdoutChunks);
      try {
        resolve(parseCatFileBatchOutput(uniqueQueries, fullBuf));
      } catch (err) {
        reject(err);
      }
    });

    const inputStr = uniqueQueries.map(q => `${q}\n`).join("");
    child.stdin.end(inputStr);
  });
}

const CHART_FILENAMES = ["Chart.yaml", "Chart.yml"];
const isChartFile = file => CHART_FILENAMES.includes(path.posix.basename(file));
const chartDirname = file => path.posix.dirname(file).replace(/^\.$/, "");
const chartFilesInDir = dir => CHART_FILENAMES.map(name => dir ? `${dir}/${name}` : name);

function chartFileInDir(listing, dir) {
  return chartFilesInDir(dir).some(file => listing.has(file));
}

function chartFileOnDisk(rootDir, dir) {
  return chartFilesInDir(dir).some(file => fs.existsSync(path.join(rootDir, file)));
}

// Return the nearest chart above a path, including the root chart (""), or null.
function chartAncestor(file, isChart) {
  for (let dir = chartDirname(file); ; dir = chartDirname(dir)) {
    if (isChart(dir)) return dir;
    if (!dir) return null;
  }
}

export async function findTouchedCharts(rootDir, mergeBase, changedPaths, headRef, chartTrees) {
  if (!changedPaths.length) return [];
  const baseListing = await chartTrees.base();
  const atBase = dir => chartFileInDir(baseListing, dir);
  const headListing = headRef ? await chartTrees.head() : null;
  const atHead = dir => headListing
    ? chartFileInDir(headListing, dir)
    : chartFileOnDisk(rootDir, dir);
  const touched = new Set();
  for (const file of changedPaths) {
    const dir = chartAncestor(file, candidate => atBase(candidate) || atHead(candidate));
    if (dir !== null) touched.add(dir);
  }
  if (!touched.size) return [];

  const baseCharts = [...baseListing].filter(isChartFile);
  const headCharts = [...await chartTrees.head()].filter(isChartFile);
  const queries = baseCharts.map(file => `${mergeBase}:${file}`);
  if (headRef) queries.push(...headCharts.map(file => `${headRef}:${file}`));
  const contents = await chartTrees.readBlobs(queries);

  // A change in a local dependency also affects every chart that includes it.
  const dependents = new Map();
  function addDependencies(file, content) {
    if (content == null) return;
    let doc;
    try {
      doc = YAML.parse(content);
    } catch {
      return;
    }
    const dir = chartDirname(file);
    for (const dep of Array.isArray(doc?.dependencies) ? doc.dependencies : []) {
      if (typeof dep?.repository !== "string" || !dep.repository.startsWith("file://")) continue;
      const target = safeRepoJoin(dir, dep.repository.slice("file://".length));
      if (!target) continue;
      if (!dependents.has(target)) dependents.set(target, new Set());
      dependents.get(target).add(dir);
    }
  }

  for (const file of baseCharts) addDependencies(file, contents.get(`${mergeBase}:${file}`)?.content);
  if (headRef) {
    for (const file of headCharts) addDependencies(file, contents.get(`${headRef}:${file}`)?.content);
  } else {
    const dirs = new Set([...baseCharts.map(chartDirname), ...headCharts.map(chartDirname), ...touched]);
    for (const dir of dirs) {
      for (const file of chartFilesInDir(dir)) {
        addDependencies(file, await readChartFileAtSide(rootDir, null, file));
      }
    }
  }

  // Set iteration also visits dependents added during the traversal, once each even in cycles.
  for (const dir of touched) {
    for (const dependent of dependents.get(dir) || []) touched.add(dependent);
  }
  return [...touched].sort((a, b) => a.localeCompare(b)).map(dir => ({ dir, atBase: atBase(dir), atHead: atHead(dir),
    ...(dependents.has(dir) && { dependents: [...dependents.get(dir)] }) }));
}

// Writes every file of the chart folder at `ref` into destDir. False when the chart has no files at that ref.
async function materializeChartAtRef(rootDir, ref, chartDir, destDir) {
  const files = await listFilesAtRef(rootDir, ref, chartDir || null);
  if (files.length === 0) return false;
  const prefix = chartDir ? `${chartDir}/` : "";
  // Raw bytes, not text: vendored subcharts (charts/*.tgz) are binary and a text round-trip corrupts them.
  for (const p of files) {
    let buf;
    try {
      ({ stdout: buf } = await execFileAsync("git", ["cat-file", "blob", `${ref}:${p}`], { cwd: rootDir, encoding: "buffer", maxBuffer: 50 * 1024 * 1024 }));
    } catch {
      continue;
    }
    const rel = prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p;
    const dest = path.join(destDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
  return true;
}

// Copies the chart folder from disk into destDir. False when the folder does not exist or holds no files.
function materializeChartFromDisk(rootDir, chartDir, destDir) {
  const src = chartDir ? path.join(rootDir, ...chartDir.split("/")) : rootDir;
  if (!fs.existsSync(src)) return false;
  let count = 0;
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (shouldSkipDir(entry.name)) continue;
        walk(path.join(dir, entry.name), childRel);
      } else if (entry.isFile()) {
        const dest = path.join(destDir, ...childRel.split("/"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(dir, entry.name), dest);
        count++;
      }
    }
  };
  walk(src, "");
  return count > 0;
}

function chartTemplatesPrefix(chartDirDisplay) {
  return chartDirDisplay ? `${chartDirDisplay}/templates/` : "templates/";
}

// The raw templates must not be parsed or reported once the chart rendered: drop them from both sides.
function removeChartTemplates(files, chartDirDisplay) {
  const prefix = chartTemplatesPrefix(chartDirDisplay);
  for (let i = files.length - 1; i >= 0; i--) {
    if (!files[i].skipped && String(files[i].path || "").startsWith(prefix)) files.splice(i, 1);
  }
}

// Several docs from one template file are joined into one file content with `---` between them.
function addRenderedDocs(files, chartDirDisplay, docs, rootDir) {
  const bySource = new Map();
  for (const doc of docs) {
    const rel = chartDirDisplay ? `${chartDirDisplay}/${doc.source}` : doc.source;
    if (!rel) continue;
    if (!bySource.has(rel)) bySource.set(rel, []);
    bySource.get(rel).push(doc.content);
  }
  for (const [rel, contents] of bySource) {
    const content = contents.join("\n---\n");
    files.push({
      path: rel,
      fullPath: path.resolve(rootDir, ...rel.split("/")),
      content,
      sha: computeBlobSha(content),
      rendered: true
    });
  }
}

function markChartTemplatesSkipped(files, chartDirDisplay, reason) {
  const prefix = chartTemplatesPrefix(chartDirDisplay);
  for (const f of files) {
    if (String(f.path || "").startsWith(prefix)) f.helmSkipReason = reason;
  }
}

const CODE_MIGRATION_EXTENSIONS = new Set([".rb", ".ts", ".js", ".py", ".java", ".kt", ".go", ".xml", ".php", ".cs"]);
const CODE_MIGRATION_EXCLUDE_TOKENS = new Set(["index", "test", "tests", "testing", "spec", "specs", "snapshot", "snapshots", "lock", "locks"]);

const MIGRATION_LANGUAGE_EXTENSIONS = new Set([".rb", ".py", ".php"]);

export function isCodeMigrationCandidate(relPath) {
  const segments = relPath.replace(/\\/g, "/").toLowerCase().split("/");
  const filename = segments.pop();
  const ext = path.extname(filename);
  if (!CODE_MIGRATION_EXTENSIONS.has(ext) || !segments.some(dir => /^(?:migrate|migrations?|flyway|changelog)$/.test(dir))) return false;
  const tokens = filename.split(/[._-]+/);
  if (tokens.some(token => CODE_MIGRATION_EXCLUDE_TOKENS.has(token))) return false;

  return /^v?\d/.test(filename) || /^\d/.test(segments.at(-1) ?? "") ||
    (MIGRATION_LANGUAGE_EXTENSIONS.has(ext) && segments.some(dir => dir === "migrate" || dir === "migrations"));
}

function sqlHasDangerousDdl(content) {
  return splitSqlStatements(content).some(s => /\b(?:DROP\s+(?:TABLE|COLUMN)|TRUNCATE)\b/i.test(s.text));
}

function isValuesFileOutsideChartName(filename) {
  return /^values.*\.ya?ml$/i.test(filename) || /-values\.ya?ml$/i.test(filename);
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonValue).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJsonValue(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const INLINE_HELM_MARKER = /\b(?:HelmRelease|Application)\b/;
const HELM_VALUE_KEYS = ["values", "valuesObject", "parameters"];

function inlineHelmValuesByDoc(content) {
  if (!INLINE_HELM_MARKER.test(content || "")) return [];
  let docs;
  try {
    docs = YAML.parseAllDocuments(content, { logLevel: "error", merge: true });
  } catch {
    return [];
  }
  const values = [];
  for (const doc of docs) {
    if (doc.errors.length) continue;
    let resource;
    try {
      resource = doc.toJS();
    } catch {
      continue;
    }
    const { kind, metadata, spec } = resource || {};
    let value;
    if (kind === "HelmRelease" && Object.hasOwn(spec || {}, "values")) {
      value = spec.values;
    } else if (kind === "Application") {
      const sources = Array.isArray(spec?.sources) ? spec.sources : [];
      const helmValues = [spec?.source, ...sources].map(source => {
        const helm = source?.helm || {};
        return Object.fromEntries(HELM_VALUE_KEYS.filter(key => Object.hasOwn(helm, key)).map(key => [key, helm[key]]));
      }).filter(helm => Object.keys(helm).length);
      if (helmValues.length) value = helmValues;
    }
    if (value !== undefined) values.push(canonicalJsonValue([kind, metadata?.namespace || "", metadata?.name || "", value]));
  }
  return values.sort();
}

export function inlineHelmValuesChanged(baseContent, headContent) {
  if (headContent == null) return false;
  const base = inlineHelmValuesByDoc(baseContent);
  const head = inlineHelmValuesByDoc(headContent);
  return base.length !== head.length || head.some((value, i) => value !== base[i]);
}

// Reads a file from one side of the comparison: the ref's tree, or the working tree when there is no ref.
async function readChartFileAtSide(rootDir, ref, repoPath) {
  if (ref) {
    try {
      const { stdout } = await execFileAsync("git", ["show", `${ref}:${repoPath}`], {
        cwd: rootDir,
        encoding: "utf8",
        maxBuffer: 50 * 1024 * 1024
      });
      return stdout;
    } catch {
      return null;
    }
  }
  try {
    return fs.readFileSync(path.join(rootDir, ...repoPath.split("/")), "utf8");
  } catch {
    return null;
  }
}

function chartHelmEntry(helmConfig, chartDir, chartDisplay) {
  const charts = helmConfig && helmConfig.charts;
  if (!charts) return null;
  return charts[chartDisplay] || charts[chartDir] || null;
}

// The values a chart is rendered with: its helm.yml entry, else the first ci/*-values.yaml from the base tree.
// Values files are read from the base side so the PR cannot choose the overrides it is checked with.
async function resolveChartValues(rootDir, mergeBase, chart, chartDisplay, opts, valuesDir) {
  const entry = chartHelmEntry(opts.helmConfig, chart.dir, chartDisplay);
  const set = entry && entry.set ? entry.set : {};
  let relativeFiles = entry && Array.isArray(entry.values) && entry.values.length > 0 ? entry.values : null;

  if (!relativeFiles) {
    // A chart that is new in the PR has no base side, hence no ci/ fallback.
    if (!chart.atBase) return { valuesFiles: [], set, used: [] };
    const prefix = chart.dir ? `${chart.dir}/` : "";
    const ciDir = chart.dir ? `${chart.dir}/ci` : "ci";
    const baseFiles = await listFilesAtRef(rootDir, mergeBase, ciDir);
    const ciFiles = baseFiles
      .filter(p => p.startsWith(`${prefix}ci/`))
      .map(p => p.slice(prefix.length))
      .filter(p => /^ci\/[^/]+-values\.ya?ml$/.test(p))
      .sort();
    relativeFiles = ciFiles.length > 0 ? [ciFiles[0]] : [];
  }

  const valuesFiles = [];
  const used = [];
  for (let i = 0; i < relativeFiles.length; i++) {
    const relative = relativeFiles[i];
    const repoPath = chart.dir ? `${chart.dir}/${relative}` : relative;
    const baseRef = chart.atBase ? mergeBase : (opts.headRef || null);
    const content = await readChartFileAtSide(rootDir, baseRef, repoPath);
    if (content == null) return { missing: relative };
    const dest = path.join(valuesDir, `${i}-${path.basename(relative)}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    valuesFiles.push(dest);
    used.push(repoPath);
  }
  return { valuesFiles, set, used };
}

// A path relative to the chart folder, resolved inside the repo; null when it escapes.
function safeRepoJoin(chartDir, relative) {
  const norm = String(relative || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  const joined = path.posix.normalize(path.posix.join(chartDir || ".", norm));
  if (joined === "." || joined === ".." || joined.startsWith("../")) return null;
  return joined.replace(/\/+$/, "");
}

function isVendoredDependency(tmpChartDir, name) {
  const chartsDir = path.join(tmpChartDir, "charts");
  if (!fs.existsSync(chartsDir)) return false;
  const depDir = path.join(chartsDir, name);
  if (fs.existsSync(path.join(depDir, "Chart.yaml"))) {
    try {
      const doc = YAML.parse(fs.readFileSync(path.join(depDir, "Chart.yaml"), "utf8"));
      if (doc && doc.name === name) return true;
    } catch {}
  }
  try {
    return fs.readdirSync(chartsDir).some(f => f.startsWith(`${name}-`) && f.endsWith(".tgz"));
  } catch {
    return false;
  }
}

// Vendors local file:// dependencies into the temp chart and removes remote ones from the temp Chart.yaml (never
// downloaded). Returns the remote dependencies in Chart.yaml order. Only the temp folders are written to.
async function prepareChartDependencies(tmpChartDir, { rootDir, ref, chartDir, useDisk }) {
  const chartYamlPath = path.join(tmpChartDir, "Chart.yaml");
  let doc;
  try {
    doc = YAML.parse(fs.readFileSync(chartYamlPath, "utf8"));
  } catch {
    return [];
  }
  const dependencies = doc && Array.isArray(doc.dependencies) ? doc.dependencies : [];
  if (dependencies.length === 0) return [];

  const kept = [];
  const remote = [];
  for (const dep of dependencies) {
    const name = dep && typeof dep.name === "string" ? dep.name : "";
    if (!name || isVendoredDependency(tmpChartDir, name)) {
      kept.push(dep);
      continue;
    }
    const repository = typeof dep.repository === "string" ? dep.repository : "";
    if (repository.startsWith("file://")) {
      const depDir = safeRepoJoin(chartDir, repository.slice("file://".length));
      if (depDir) {
        const dest = path.join(tmpChartDir, "charts", name);
        fs.mkdirSync(dest, { recursive: true });
        const copied = useDisk
          ? materializeChartFromDisk(rootDir, depDir, dest)
          : await materializeChartAtRef(rootDir, ref, depDir, dest);
        if (copied) {
          kept.push(dep);
          continue;
        }
        fs.rmSync(dest, { recursive: true, force: true });
      }
    }
    remote.push({ name, repository });
  }

  if (remote.length > 0) {
    doc.dependencies = kept;
    fs.writeFileSync(chartYamlPath, YAML.stringify(doc));
    try {
      fs.rmSync(path.join(tmpChartDir, "Chart.lock"), { force: true });
    } catch {}
  }
  return remote;
}

async function renderHelmCharts({ rootDir, mergeBase, changedPaths, baseFiles, headFiles, opts, display, helmNotices, chartTrees }) {
  const charts = await findTouchedCharts(rootDir, mergeBase, changedPaths, opts.headRef, chartTrees);
  if (charts.length === 0) return [];
  const outcomes = [];

  // Check for helm.yml chart keys that don't match any found chart folder
  const helmConfigCharts = opts.helmConfig && opts.helmConfig.charts ? Object.keys(opts.helmConfig.charts) : [];
  // helm.yml keys may be written relative to the scanned folder or to the repo root (chartHelmEntry accepts both).
  const foundChartDirs = new Set(charts.flatMap(c => [c.dir, display(c.dir)]));
  for (const key of helmConfigCharts) {
    if (!foundChartDirs.has(key)) {
      console.error(`notice: .archtour/helm.yml: chart "${key}" was not found (keys are chart folders relative to the scanned folder)`);
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-helm-"));
  try {
    let index = 0;
    for (const chart of charts) {
      const chartDir = chart.dir;
      const chartDisplay = display(chartDir);
      const baseTmp = path.join(tmpRoot, `${index}-base`);
      const headTmp = path.join(tmpRoot, `${index}-head`);
      index++;
      fs.mkdirSync(baseTmp, { recursive: true });
      fs.mkdirSync(headTmp, { recursive: true });

      const baseExists = chart.atBase ? await materializeChartAtRef(rootDir, mergeBase, chartDir, baseTmp) : false;
      const headExists = !chart.atHead
        ? false
        : (opts.headRef
          ? await materializeChartAtRef(rootDir, opts.headRef, chartDir, headTmp)
          : materializeChartFromDisk(rootDir, chartDir, headTmp));

      const valuesDir = path.join(tmpRoot, `${index}-values`);
      const values = baseExists || headExists
        ? await resolveChartValues(rootDir, mergeBase, chart, chartDisplay, opts, valuesDir)
        : { valuesFiles: [], set: {} };
      if (values.missing) {
        const reason = `Helm values file ${values.missing} not found in the base branch`;
        markChartTemplatesSkipped(baseFiles, chartDisplay, reason);
        markChartTemplatesSkipped(headFiles, chartDisplay, reason);
        outcomes.push({ dir: chartDir, chartDisplay, ok: false, why: reason });
        continue;
      }

      const baseRemote = baseExists
        ? await prepareChartDependencies(baseTmp, { rootDir, ref: mergeBase, chartDir, useDisk: false })
        : [];
      const headRemote = headExists
        ? await prepareChartDependencies(headTmp, { rootDir, ref: opts.headRef || null, chartDir, useDisk: !opts.headRef })
        : [];
      const renderOpts = { helmBin: opts.helmBin, valuesFiles: values.valuesFiles, set: values.set };
      const baseRender = baseExists ? await renderChart(baseTmp, renderOpts) : null;
      const headRender = headExists ? await renderChart(headTmp, renderOpts) : null;

      const baseOk = !baseExists || Boolean(baseRender && baseRender.ok);
      const headOk = !headExists || Boolean(headRender && headRender.ok);

      if (baseOk && headOk) {
        removeChartTemplates(baseFiles, chartDisplay);
        removeChartTemplates(headFiles, chartDisplay);
        if (baseRender && baseRender.ok) addRenderedDocs(baseFiles, chartDisplay, baseRender.docs, rootDir);
        if (headRender && headRender.ok) addRenderedDocs(headFiles, chartDisplay, headRender.docs, rootDir);
        outcomes.push({
          dir: chartDir,
          chartDisplay,
          ok: true,
          why: null,
          // The override values files the chart was rendered with, read from the base branch (T-121). Empty for a
          // chart that only exists at the head: its values are the PR's own files, not base ones.
          valuesFiles: chart.atBase ? (values.used || []) : []
        });
        const remoteDeps = headExists ? headRemote : baseRemote;
        if (remoteDeps.length > 0) {
          const list = remoteDeps.map(d => `${d.name} (${d.repository})`).join(", ");
          const message = `Helm chart ${chartDisplay || "."}: dependencies not vendored, rendered without them: ${list}; vendor them in charts/ to check them`;
          helmNotices.push({ chart: chartDisplay, message });
        }
      } else {
        const failed = [baseRender, headRender].find(r => r && !r.ok);
        const reason = `Helm template: helm template failed (${failed ? failed.error : "unknown error"}); render it in CI and scan the output`;
        markChartTemplatesSkipped(baseFiles, chartDisplay, reason);
        markChartTemplatesSkipped(headFiles, chartDisplay, reason);
        outcomes.push({ dir: chartDir, chartDisplay, ok: false, why: reason, baseFailed: baseExists && !baseOk, dependents: chart.dependents });
      }
    }
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
  return outcomes;
}

/**
 * Loads changed facts for both base (via git show or batched git cat-file) and head (from disk).
 */
export async function getChangedFacts(repoDir, changedFromRef, opts = {}, cache = null) {
  const rootDir = await getGitRoot(repoDir);
  // A recorded commit has no working-tree HEAD to merge with: the base ref the caller passed (the commit's parent) is
  // the base side. getMergeBase stays untouched for the working-tree path.
  const mergeBase = opts.headRef
    ? (await execFileAsync("git", ["rev-parse", "--verify", `${changedFromRef}^{commit}`], { cwd: rootDir, encoding: "utf8" })).stdout.trim()
    : await getMergeBase(rootDir, changedFromRef);
  // The scanned folder inside the repo ("" = repo root). Only files under it count, and fact paths are relative to it,
  // exactly like a full scan of that folder (dev compose ids and exceptions use these paths).
  const scope = repoScope(rootDir, repoDir);
  const inScope = (p) => !scope || p.startsWith(scope + "/");
  const display = (p) => (scope ? p.slice(scope.length + 1) : p);

  const renames = new Map();
  // 1. List changed files under the scanned folder
  const allChanged = await getChangedFiles(rootDir, mergeBase, { ...opts, renames });
  const rawChanged = allChanged.filter(inScope);
  const changedNames = [...new Set([...rawChanged, ...renames.values()].filter(inScope).map(display))];
  let baseTree, headTree;
  const chartTrees = {
    base: () => baseTree ??= listFilesAtRef(rootDir, mergeBase).then(files => new Set(files)),
    head: () => headTree ??= listFilesAtRef(rootDir, opts.headRef || "HEAD").then(files => new Set(files)),
    readBlobs: queries => batchCatFile(rootDir, queries)
  };

  // 2. Filter to candidate sources
  let candidateChanged = rawChanged.filter(p => isCandidateSource(display(p), opts));

  // If a migration was renamed or moved out of scope, add the old path to candidateChanged
  for (const [newPath, oldPath] of renames) {
    if (inScope(oldPath) && isCandidateSource(display(oldPath), opts) &&
        !(inScope(newPath) && isCandidateSource(display(newPath), opts))) {
      if (!candidateChanged.includes(oldPath)) {
        candidateChanged.push(oldPath);
      }
      renames.delete(newPath);
    }
  }

  // 3. Expand cumulative SQL migration and GraphQL directories
  const candidatePaths = (await expandDirectoryCandidates(rootDir, mergeBase, candidateChanged, { ...opts, renames })).filter(inScope);

  const baseFiles = [];
  const headFiles = [];

  function sourceFromBytes(shown, fullPath, bytes) {
    const reason = unreadableContentReason(bytes);
    if (reason) return skippedSource(shown, fullPath, reason, bytes);
    const content = bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const sha = computeBlobSha(bytes);
    return { path: shown, fullPath, content, sha, byteLength: bytes.length, fingerprint: contentHash(bytes) };
  }

  function specialSource(shown, fullPath, mode) {
    if (mode === "120000") return skippedSource(shown, fullPath, "symbolic link: link targets are not read");
    if (mode === "160000") return skippedSource(shown, fullPath, "Git submodule: contents are not checked");
    return null;
  }

  for (const relPath of rawChanged) {
    const committed = allChanged.committedModes.get(relPath);
    const working = allChanged.workingModes.get(relPath);
    const before = committed?.before ?? working?.before;
    const after = working?.after ?? committed?.after;
    if (before === "160000" || after === "160000") {
      const shown = display(relPath);
      const fullPath = path.resolve(rootDir, relPath);
      if (before === "160000") baseFiles.push(specialSource(shown, fullPath, before));
      if (after === "160000") headFiles.push(specialSource(shown, fullPath, after));
    }
  }

  const headQueries = new Map();
  for (const relPath of candidatePaths) {
    const fullPath = path.resolve(rootDir, relPath);
    const shown = display(relPath);
    const committed = allChanged.committedModes.get(relPath);
    const working = allChanged.workingModes.get(relPath);
    const special = specialSource(shown, fullPath, working?.after ?? committed?.after);
    if (special) {
      if ((working?.after ?? committed?.after) !== "160000") headFiles.push(special);
      continue;
    }
    if (opts.headRef) {
      headQueries.set(opts.headRef + ":" + relPath, { shown, fullPath });
      continue;
    }
    try {
      let parent = path.dirname(fullPath);
      let linkedParent = false;
      while (parent !== rootDir) {
        if (fs.lstatSync(parent).isSymbolicLink()) { linkedParent = true; break; }
        parent = path.dirname(parent);
      }
      if (linkedParent || fs.lstatSync(fullPath).isSymbolicLink()) {
        headFiles.push(specialSource(shown, fullPath, "120000"));
      } else {
        headFiles.push(sourceFromBytes(shown, fullPath, fs.readFileSync(fullPath)));
      }
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") headFiles.push(skippedSource(shown, fullPath, err.message));
    }
  }
  for (const [query, res] of await batchCatFile(rootDir, [...headQueries.keys()])) {
    const { shown, fullPath } = headQueries.get(query);
    if (res) headFiles.push(sourceFromBytes(shown, fullPath, res.buffer));
  }

  // Read renamed non-migration files at their old base paths, displaying them at their new paths.
  const queryMeta = [];
  for (const relPath of candidatePaths) {
    const fullPath = path.resolve(rootDir, relPath);
    const shown = display(relPath);
    const isMigration = isSqlMigrationCandidate(relPath, fullPath, path.basename(relPath));
    const oldPath = renames.get(relPath);
    const gitPath = (!isMigration && oldPath && inScope(oldPath) && isCandidateSource(display(oldPath), opts)) ? oldPath : relPath;
    const committed = allChanged.committedModes.get(relPath) ?? allChanged.committedModes.get(gitPath);
    const working = allChanged.workingModes.get(relPath);
    const mode = committed?.before ?? working?.before;
    const special = specialSource(shown, fullPath, mode);
    if (special) {
      if (mode !== "160000") baseFiles.push(special);
    } else {
      queryMeta.push({ shown, fullPath, query: mergeBase + ":" + gitPath, renamed: gitPath !== relPath });
    }
  }
  const batchResults = await batchCatFile(rootDir, queryMeta.map(meta => meta.query));

  // Expanded siblings may also include the old path of a renamed file.
  const readAsRenamed = new Set(queryMeta.filter(m => m.renamed).map(m => m.query));
  for (const meta of queryMeta) {
    if (!meta.renamed && readAsRenamed.has(meta.query)) continue;
    const res = batchResults.get(meta.query);
    if (res) baseFiles.push(sourceFromBytes(meta.shown, meta.fullPath, res.buffer));
  }

  const rawYaml = new Map(headFiles.filter(f => /\.ya?ml$/i.test(f.path)).map(f => [f.path, f.error || f.skipped ? null : f.content]));

  // Render every touched Helm chart and replace its raw templates with the rendered manifests.
  const helmNotices = [];
  let chartOutcomes = null;
  if (opts.renderHelm === "on") {
    chartOutcomes = await renderHelmCharts({ rootDir, mergeBase, changedPaths: allChanged, baseFiles, headFiles, opts, display, helmNotices, chartTrees });
  }

  // Include chart files added above the scanned folder as well as those inside it.
  const addedCharts = new Set();
  const changedChartFiles = allChanged.filter(isChartFile);
  if (changedChartFiles.length) {
    const baseListing = await chartTrees.base();
    for (const file of changedChartFiles) {
      if (!baseListing.has(file)) addedCharts.add(path.resolve(rootDir, file));
    }
  }
  const baseFacts = await extractFactsWithCache(baseFiles, cache, { rootDir, addedCharts });
  const headFacts = await extractFactsWithCache(headFiles, cache, { rootDir, addedCharts });
  if (helmNotices.length > 0) headFacts._helmDependencyNotices = helmNotices;

  // T-119: a touched chart that was not rendered successfully (render off, a failed render,
  // or a missing values file) leaves its non-template chart files unchecked. Report each
  // changed file inside the chart folder (outside templates/) ending in .yaml/.yml/.tpl/.tgz
  // as skipped so the check never passes silently when it did not look.
  const notRendered = [];
  if (opts.renderHelm === "off") {
    const charts = await findTouchedCharts(rootDir, mergeBase, allChanged, opts.headRef, chartTrees);
    for (const chart of charts) {
      notRendered.push({ dir: chart.dir, chartDisplay: display(chart.dir), why: "helm not found or --render-helm off" });
    }
  } else if (chartOutcomes) {
    for (const o of chartOutcomes) {
      if (!o.ok) notRendered.push(o);
    }
  }

  // A library chart cannot be rendered by itself: its helpers were checked when every chart that uses it was rendered.
  const outcomeByDir = new Map((chartOutcomes || []).map(o => [o.dir, o]));
  const renderedByUsers = (o, seen = new Set()) => {
    if (!o || seen.has(o.dir)) return false;
    seen.add(o.dir);
    return o.ok || (o.dependents?.length > 0 && o.dependents.every(dir => renderedByUsers(outcomeByDir.get(dir), new Set(seen))));
  };

  if (notRendered.length > 0) {
    const chartExtensions = /\.(?:ya?ml|json|tpl|tgz)$/i;
    const flaggedCharts = new Set();
    const alreadySkipped = new Set(headFacts.skipped.map(s => s.path));
    for (const s of Array.isArray(headFacts?.skipped) ? headFacts.skipped : []) {
      const sp = String(s.path || "");
      if (!sp) continue;
      for (const nr of notRendered) {
        if (flaggedCharts.has(nr.chartDisplay)) continue;
        const prefix = nr.chartDisplay ? `${nr.chartDisplay}/` : "";
        if (sp === nr.chartDisplay || sp.startsWith(prefix)) {
          flaggedCharts.add(nr.chartDisplay);
        }
      }
    }

    for (const p of rawChanged) {
      const displayP = display(p);
      const hit = notRendered.find(nr => {
        const prefix = nr.chartDisplay ? `${nr.chartDisplay}/` : "";
        return displayP === nr.chartDisplay || displayP.startsWith(prefix);
      });
      if (!hit || alreadySkipped.has(displayP)) continue;
      const templatePrefix = hit.chartDisplay ? hit.chartDisplay + "/templates/" : "templates/";
      const helper = displayP.startsWith(templatePrefix) && /\.tpl$/i.test(displayP);
      if (!helper && displayP.startsWith(templatePrefix)) continue;
      if (helper && renderedByUsers(hit)) continue;
      if (!chartExtensions.test(path.basename(displayP))) continue;
      const skip = {
        path: displayP,
        reason: helper ? "Helm template: render with `helm template` and scan the output" : `Helm chart ${hit.chartDisplay || "."} was not rendered (${hit.why}); a change to ${path.basename(displayP)} can change every manifest`,
        coverageOnly: !helper && flaggedCharts.has(hit.chartDisplay)
      };
      if (!headFacts.skipped) headFacts.skipped = [];
      headFacts.skipped.push(skip);
      if (hit.baseFailed && await pathExistsAtRef(rootDir, mergeBase, p)) {
        if (!baseFacts.skipped) baseFacts.skipped = [];
        baseFacts.skipped.push(skip);
      }
    }
  }

  // T-121: a chart is rendered with override values files that are always read from the base branch (the
  // helm.yml `values` list, else the first ci/*-values.yaml). When the PR itself changes one of those files,
  // the change was not rendered and not reported: say so instead of passing silently. The chart's own
  // values.yaml is not in that list unless helm.yml names it (then the base copy overrides the PR's edits too).
  if (chartOutcomes) {
    const changedShown = new Set(rawChanged.map(p => display(p)));
    const flaggedValues = new Set();
    for (const o of chartOutcomes) {
      if (!o.ok) continue;
      for (const repoPath of o.valuesFiles || []) {
        const shown = display(repoPath);
        if (!changedShown.has(shown) || flaggedValues.has(shown)) continue;
        flaggedValues.add(shown);
        if (!headFacts.skipped) headFacts.skipped = [];
        headFacts.skipped.push({
          path: shown,
          reason: `Helm values file ${shown} of chart ${o.chartDisplay || "."} is read from the base branch; the change in this PR takes effect after merge and was not checked`
        });
      }
    }
  }

  // Add folder skip notices: files in rawChanged that are not candidates but whose basename is a candidate
  // and are excluded only by default skipped folders (not user --ignore)
  for (const displayP of changedNames) {
    const isCandidate = isCandidateSource(displayP, opts);
    if (isCandidate) continue; // Already in candidatePaths

    // Check if the basename alone is a candidate (file name is checkable)
    const filename = path.basename(displayP);
    const isNameCandidate = isCandidateFile(filename, displayP, path.resolve(repoDir, displayP));
    if (!isNameCandidate) continue; // Not a candidate file

    // Check if it's excluded only by default skipped folder
    const segments = displayP.split(/[\/\\]/);
    segments.pop(); // Remove filename
    let excludedByDefaultFolder = false;
    for (const seg of segments) {
      if (shouldSkipDir(seg)) {
        excludedByDefaultFolder = true;
        break;
      }
      if (!opts.includeTests && (DEFAULT_TEST_DIR_NAMES.has(seg) || DEFAULT_TEST_DIR_NAMES.has(seg.toLowerCase()))) {
        // Check if user explicitly included this path
        const userIgnoreList = opts.ignore ? (Array.isArray(opts.ignore) ? opts.ignore : [opts.ignore]) : [];
        const normalizedUserIgnores = userIgnoreList
          .map(s => String(s).trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
          .filter(Boolean);
        const hasUserIgnoreUnderDir = normalizedUserIgnores.some(upth => upth.startsWith(seg + "/"));
        if (!hasUserIgnoreUnderDir) {
          excludedByDefaultFolder = true;
          break;
        }
      }
    }

    if (excludedByDefaultFolder) {
      // Find which segment is the skip folder
      let skipFolder = null;
      for (const seg of segments) {
        if (shouldSkipDir(seg)) {
          skipFolder = seg;
          break;
        }
        if (!opts.includeTests && (DEFAULT_TEST_DIR_NAMES.has(seg) || DEFAULT_TEST_DIR_NAMES.has(seg.toLowerCase()))) {
          skipFolder = seg;
          break;
        }
      }
      if (!headFacts.skipped) headFacts.skipped = [];
      headFacts.skipped.push({
        path: displayP,
        reason: `in a folder Archtour skips by default (${skipFolder}/); use --include-tests or the paths input to check it`,
        folderSkip: true
      });
    }
  }

  // Read only changed files that can produce a notice, reusing raw YAML already read for facts.
  const unreadable = new Set([
    ...headFacts.skipped.map(s => s.path),
    ...headFacts.parseErrors.map(e => e.file || e.path)
  ]);
  for (const file of rawChanged) {
    const shown = display(file);
    if (unreadable.has(shown)) continue;
    const filename = path.posix.basename(file);
    const yaml = /\.ya?ml$/i.test(filename);
    const values = yaml && isValuesFileOutsideChartName(filename);
    const code = isCodeMigrationCandidate(shown);
    const sql = /\.sql$/i.test(filename) && !isSqlMigrationCandidate(shown, path.resolve(rootDir, file), filename);
    if (!yaml && !code && !sql) continue;

    const existsInHead = () => opts.headRef
      ? chartTrees.head().then(listing => listing.has(file))
      : fs.existsSync(path.join(rootDir, file));
    let reason;
    if (code) {
      if (!await existsInHead()) continue;
      reason = "migration written in code is not read; only .sql migrations are checked, so move this change into a .sql migration or check it another way";
    } else if (values && await existsInHead()) {
      const [baseListing, headListing] = await Promise.all([chartTrees.base(), chartTrees.head()]);
      if (chartAncestor(file, dir => chartFileInDir(baseListing, dir) || chartFileInDir(headListing, dir) ||
          (!opts.headRef && chartFileOnDisk(rootDir, dir))) === null) {
        reason = "values for a chart that is not in this repo are not rendered; render the chart in CI and scan the output, or move the chart into this repo";
      }
    }

    if (!reason) {
      const headContent = rawYaml.has(shown) ? rawYaml.get(shown) : await readChartFileAtSide(rootDir, opts.headRef, file);
      if (headContent == null) continue;
      if (sql && sqlHasDangerousDdl(headContent)) {
        reason = "SQL file outside the known migration folders contains DROP TABLE, DROP COLUMN or TRUNCATE and is not checked; add its folder with --migration-dir <path> to have it checked";
      } else if (yaml) {
        const basePath = renames.get(file) || file;
        const query = `${mergeBase}:${basePath}`;
        const baseContent = batchResults.has(query) ? batchResults.get(query)?.content : await readChartFileAtSide(rootDir, mergeBase, basePath);
        if (inlineHelmValuesChanged(baseContent, headContent)) {
          reason = "inline Helm values changed: values for a chart that is not in this repo are not rendered; render the chart in CI and scan the output, or move the chart into this repo";
        }
      }
    }
    if (reason) headFacts.skipped.push({ path: shown, reason, noticeOnly: true });
  }

  baseFacts._renames = renames;
  headFacts._renames = renames;

  // changedPaths: every file the change touches under the scanned folder, relative to it (candidatePaths also holds the
  // expanded migration and GraphQL folders, which the change did not touch).
  return { baseFacts, headFacts, mergeBase, candidatePaths, rootDir, changedPaths: changedNames };
}

// Rebuild the full static scan at the merge base. Reuse the working tree scan for
// unchanged files and read the original paths of edits, deletions, and renames.
export async function getBaseStateFacts(targetDir, changed, currentFiles, opts) {
  const { rootDir, mergeBase, changedPaths } = changed;
  const scope = repoScope(rootDir, targetDir);
  const prefix = scope ? scope + "/" : "";
  const args = ["ls-tree", "-r", "-z", mergeBase];
  if (scope) args.push("--", ":(literal)" + scope);
  const { stdout } = await execFileAsync("git", args, { cwd: rootDir, encoding: "utf8", maxBuffer: 200 * 1024 * 1024 });
  const tree = new Map();
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const name = entry.slice(tab + 1);
    if (name.startsWith(prefix)) tree.set(name.slice(prefix.length), entry.slice(0, tab).split(" ")[0]);
  }

  const edited = new Set(changedPaths);
  const current = new Map(currentFiles.map(file => [file.path, file]));
  const files = [];
  const queries = new Map();
  const changedCharts = changedPaths.filter(isChartFile).map(file => path.posix.dirname(file));
  const hasBaseChart = dir => ["Chart.yaml", "Chart.yml"].some(name => tree.get(dir ? dir + "/" + name : name)?.startsWith("100"));
  for (const [name, mode] of tree) {
    if (!mode.startsWith("100")) continue;
    const existing = current.get(name);
    const chartChanged = changedCharts.some(dir => dir === "." || name.startsWith(dir + "/"));
    if (!edited.has(name) && !chartChanged) {
      if (existing) files.push(existing);
      continue;
    }
    const chart = chartAncestor(name, hasBaseChart);
    const chartRoot = chart === "" ? "." : chart;
    const isHelper = chart !== null && name.startsWith(chart ? chart + "/templates/" : "templates/") && /\.tpl$/i.test(name);
    const fullPath = path.resolve(targetDir, name);
    const maxDepth = opts.maxDepth ?? 12;
    if (name.split("/").length > Math.max(1, maxDepth)) continue;
    // Use the same folder filters as a full scan, including the configured SQL migration paths.
    const probe = isHelper || (name.endsWith(".sql") && isSqlMigrationCandidate(name, fullPath, path.basename(name)))
      ? name + ".yaml" : name;
    if (!isCandidateSource(probe, opts) && !existing) continue;
    queries.set(mergeBase + ":" + prefix + name, { name, fullPath, isHelper, chartRoot });
  }

  // Bound the batch size by path count so repositories with many changed files do
  // not need to hold every old blob in memory at once.
  const keys = [...queries.keys()];
  for (let i = 0; i < keys.length; i += 32) {
    for (const [query, res] of await batchCatFile(rootDir, keys.slice(i, i + 32))) {
      if (!res) throw new Error("Unable to read base candidate " + query);
      const { name, fullPath, isHelper, chartRoot } = queries.get(query);
      // An unread base file (encoding here, size in extractFacts) hides older problems: the base count gets lower, so the check stricter.
      const reason = unreadableContentReason(res.buffer);
      const file = reason ? skippedSource(name, fullPath, reason, res.buffer)
        : classifyDiscoveredSource(name, fullPath, res.content, { isHelper, chartRoot });
      if (file) files.push(file);
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
  return extractFacts(files, { rootDir: targetDir });
}

// Repo-relative, forward-slash path of dir inside rootDir ("" for the root itself).
// Real paths on both sides: git reports the resolved root, while the folder may be given through a symlink (macOS /var ->
// /private/var) or an 8.3 short name (Windows runners: C:\Users\RUNNER~1). Comparing unresolved paths put every file "outside"
// the scope, so the check passed without looking at anything.
function repoScope(rootDir, dir) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(rootDir), real(dir)).split(path.sep).join("/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`the scanned folder ${dir} is not inside the git repository ${rootDir}`);
  }
  return rel === "" || rel === "." ? "" : rel.replace(/\/+$/, "");
}

/**
 * Resolves the base policy directory.
 * If policyFrom is base, extracts base .archtour files from mergeBase if needed.
 */
export async function resolveBasePolicy(repoDir, mergeBase, policyFrom = "base") {
  const rootDir = await getGitRoot(repoDir);
  const realPath = (p) => {
    try {
      return fs.realpathSync.native(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  if (policyFrom === "head") {
    // A subfolder scan uses the nearest .archtour/ on disk above it, up to the git root (the PR cannot escape its own policy)
    const startDir = path.resolve(repoDir);
    const realRoot = realPath(rootDir);
    let dir = realPath(startDir);
    while (true) {
      if (fs.existsSync(path.join(dir, ".archtour"))) {
        if (dir !== realPath(startDir)) {
          const rel = path.relative(realRoot, dir).split(path.sep).join("/") || ".";
          console.error(`notice: using the policy in ${rel}/.archtour/ from the PR (head)`);
        }
        return { policyDir: dir, isBootstrap: false, cleanup: () => {} };
      }
      const relToRoot = path.relative(realRoot, dir);
      if (relToRoot === "" || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return { policyDir: startDir, isBootstrap: false, cleanup: () => {} };
  }
  const scope = repoScope(rootDir, repoDir);
  let prefix = scope ? `${scope}/` : "";
  const git = (args) => execFileAsync("git", args, { cwd: rootDir, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });

  // A ref that does not resolve is a config error, never "no base policy" (that would silently use the PR's own policy)
  await git(["rev-parse", "--verify", `${mergeBase}^{commit}`]);

  let policyFiles = [];
  try {
    const { stdout } = await git(["ls-tree", "-r", "--name-only", "-z", mergeBase, "--", `${prefix}.archtour`]);
    policyFiles = stdout.split("\0").filter(Boolean);
  } catch {}

  // A subfolder without its own policy uses the nearest one on the base branch, up to the repo root.
  if (policyFiles.length === 0 && scope) {
    const parts = scope.split("/");
    for (let i = parts.length - 1; i >= 0; i--) {
      const parentScope = parts.slice(0, i).join("/");
      const tryPrefix = parentScope ? `${parentScope}/` : "";
      let files = [];
      try {
        const { stdout } = await git(["ls-tree", "-r", "--name-only", "-z", mergeBase, "--", `${tryPrefix}.archtour`]);
        files = stdout.split("\0").filter(Boolean);
      } catch {}
      if (files.length > 0) {
        policyFiles = files;
        prefix = tryPrefix;
        console.error(`notice: using the policy in ${parentScope || "."}/.archtour/ from the base branch`);
        break;
      }
    }
  }

  if (policyFiles.length === 0) {
    console.error("notice: base has no .archtour/, using the built-in recommended rules (a new policy applies after merge)");
    const tmpPolicyDir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-base-policy-"));
    const cleanup = () => {
      try {
        fs.rmSync(tmpPolicyDir, { recursive: true, force: true });
      } catch {}
    };
    return { policyDir: tmpPolicyDir, isBootstrap: true, cleanup };
  }

  // The base policy is written to a temp folder laid out like the scanned folder (<tmp>/.archtour/...).
  const tmpPolicyDir = fs.mkdtempSync(path.join(os.tmpdir(), "archtour-base-policy-"));
  const cleanup = () => {
    try {
      fs.rmSync(tmpPolicyDir, { recursive: true, force: true });
    } catch {}
  };

  const written = new Set();
  const fetchFile = async (repoPath) => {
    if (written.has(repoPath)) return false;
    written.add(repoPath);
    const { stdout } = await git(["show", `${mergeBase}:${repoPath}`]);
    const dest = path.join(tmpPolicyDir, ...repoPath.slice(prefix.length).split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, stdout);
    return stdout;
  };

  try {
    const queue = [];
    for (const p of policyFiles) {
      const content = await fetchFile(p);
      if (/\.ya?ml$/i.test(p)) queue.push({ repoPath: p, content });
    }
    // Follow relative `extends` (string or list, any YAML style). Files outside the scanned folder cannot be laid out in the
    // temp folder; they are left out and loadRules then fails with a config error (exit 3) instead of using other rules.
    while (queue.length > 0) {
      const { repoPath, content } = queue.shift();
      let doc;
      try {
        doc = YAML.parse(content);
      } catch {
        continue; // loadRules reports the parse error
      }
      const ext = doc && doc.extends;
      const items = Array.isArray(ext) ? ext : (typeof ext === "string" ? [ext] : []);
      for (const item of items) {
        if (typeof item !== "string" || item.trim().startsWith("archtour:")) continue;
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(repoPath), item.trim()));
        if (target.startsWith("../") || (prefix && !target.startsWith(prefix))) continue;
        try {
          const extContent = await fetchFile(target);
          if (extContent !== false) queue.push({ repoPath: target, content: extContent });
        } catch {}
      }
    }
  } catch {
    cleanup();
    throw new Error(`could not read the base policy (${prefix}.archtour) at ${mergeBase}`);
  }

  return { policyDir: tmpPolicyDir, isBootstrap: false, cleanup };
}

/**
 * Evaluates one commit against its parent exactly like `check --changed-from` does: changed facts -> diff -> rules.
 * opts.headRef (the commit sha) reads the head side from git; opts.preloadedRules (an array) skips the policy folder.
 * Returns { baseFacts, headFacts, events, findings, candidatePaths }.
 */
export async function evaluateChangedCommit(repoDir, baseRef, opts = {}) {
  const changedRes = await getChangedFacts(repoDir, baseRef, opts, null);
  const { baseFacts, headFacts, candidatePaths } = changedRes;
  const diff = diffFacts(baseFacts, headFacts);

  let rules;
  if (Array.isArray(opts.preloadedRules)) {
    rules = opts.preloadedRules;
  } else {
    const policy = await resolveBasePolicy(repoDir, baseRef, opts.policyFrom || "base");
    try {
      const rulesResult = loadRules(opts.rules, { headDir: policy.policyDir, basePath: policy.policyDir, policyDir: policy.policyDir });
      rules = rulesResult.rules || [];
    } finally {
      policy.cleanup();
    }
  }

  const evalRes = evaluateRules(rules, diff, baseFacts, headFacts, opts);
  return { baseFacts, headFacts, events: diff.events, findings: evalRes.findings || [], candidatePaths };
}
