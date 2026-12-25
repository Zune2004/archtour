import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));

let CACHE_VERSION = "0.1.0";
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, "..", "package.json"), "utf8"));
  if (pkg.version) CACHE_VERSION = pkg.version;
} catch {}
// Facts also change when the code that extracts them changes without a new package version.
try {
  const code = crypto.createHash("sha1");
  for (const file of fs.readdirSync(TOOLS_DIR).filter(f => f.endsWith(".mjs")).sort()) {
    code.update(`${file}\0`).update(fs.readFileSync(path.join(TOOLS_DIR, file)));
  }
  CACHE_VERSION += `+${code.digest("hex").slice(0, 12)}`;
} catch {}

export { CACHE_VERSION };

/**
 * Computes the Git blob SHA-1 for a string or Buffer.
 * Git blobs are formatted as: "blob <length>\0<content>"
 */
export function computeBlobSha(content) {
  if (content == null) return null;
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

function cacheKey(sha, targetPath) {
  return crypto.createHash("sha1").update(`${sha}\0${targetPath.replace(/\\/g, "/")}`).digest("hex");
}

// Facts depend on both the blob and the path used to extract them.
export class FactsCache {
  constructor(cacheDir) {
    this.cacheDir = cacheDir ? path.resolve(cacheDir) : null;
    this.memoryCache = new Map();
  }

  get(sha, targetPath) {
    if (!sha || !targetPath) return null;
    const key = cacheKey(sha, targetPath);
    if (this.memoryCache.has(key)) return this.memoryCache.get(key);
    if (!this.cacheDir) return null;

    try {
      const entry = JSON.parse(fs.readFileSync(path.join(this.cacheDir, `${key}.json`), "utf8"));
      if (entry.version === CACHE_VERSION && entry.key === key && Array.isArray(entry.facts?.entities) &&
          Array.isArray(entry.facts.relations) && Array.isArray(entry.facts.sources)) {
        this.memoryCache.set(key, entry.facts);
        return entry.facts;
      }
    } catch {
      // Missing or damaged entries can be rebuilt.
    }
    return null;
  }

  set(sha, facts, targetPath = facts?.sources?.[0]?.path) {
    if (!sha || !facts || !targetPath) return;
    const key = cacheKey(sha, targetPath);
    this.memoryCache.set(key, facts);
    if (this.cacheDir) {
      try {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        fs.writeFileSync(path.join(this.cacheDir, `${key}.json`), JSON.stringify({ version: CACHE_VERSION, key, facts }));
      } catch {
        // A cache write failure does not affect the scan.
      }
    }
  }

  has(sha, targetPath) {
    return this.get(sha, targetPath) != null;
  }
}
