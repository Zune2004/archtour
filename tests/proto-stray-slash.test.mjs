import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const facts = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "facts.mjs")).href;

// Found on a public repository: an nsjail config named *.proto with "/tmp" in a # comment ate all memory.
test("a lone slash in a .proto file does not hang the check, and what follows is still read", () => {
  for (const before of ["# only writable path besides /tmp.\n", "/", "a / b\n", "/ /\n"]) {
    const content = `${before}\nmessage User { string name = 1; }\n`;
    const code = `import(${JSON.stringify(facts)}).then((m) => {
      const f = m.extractFacts([{ path: "a.proto", content: ${JSON.stringify(content)} }]);
      process.stdout.write(f.entities.map((e) => e.id).join());
    })`;
    const run = spawnSync(process.execPath, ["--max-old-space-size=200", "-e", code], { encoding: "utf8", timeout: 15000 });
    assert.equal(run.status, 0, JSON.stringify(before));
    assert.match(run.stdout, /User/, JSON.stringify(before));
  }
});
