import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a cache written by other extraction code is not read, even at the same package version", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "facts-cache-code-"));
  try {
    const copy = path.join(dir, "tools");
    fs.mkdirSync(copy);
    fs.copyFileSync(path.join(root, "package.json"), path.join(dir, "package.json"));
    for (const file of ["facts-cache.mjs", "facts.mjs"]) fs.copyFileSync(path.join(root, "tools", file), path.join(copy, file));
    const run = code => execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { FactsCache } from ${JSON.stringify(pathToFileURL(path.join(copy, "facts-cache.mjs")).href)};
       const cache = new FactsCache(${JSON.stringify(path.join(dir, "cache"))}); ${code}`], { encoding: "utf8" }).trim();
    const get = `console.log(cache.get("abc", "a.sql") ? "hit" : "miss")`;
    run(`cache.set("abc", { entities: [], relations: [], sources: [] }, "a.sql")`);
    assert.equal(run(get), "hit", "the same code must keep its cache");
    fs.appendFileSync(path.join(copy, "facts.mjs"), "\n// another rule\n");
    assert.equal(run(get), "miss");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
