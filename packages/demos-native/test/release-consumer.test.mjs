import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyConsumerSboms } from "../scripts/verify-consumer-sboms.mjs";

test("rejects a forbidden transitive package in the installed consumer", (t) => {
  const root = mkdtempSync(join(tmpdir(), "native-deny-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, "node_modules", "consumer-helper");
  const transitive = join(parent, "node_modules", "aliased-provider");
  mkdirSync(transitive, { recursive: true });
  for (const [directory, name] of [[parent, "consumer-helper"], [transitive, "@near-js/providers"]]) {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  }
  function npm(args) {
    assert.deepEqual(args, ["ls", "--all", "--omit=dev", "--parseable"]);
    return [root, parent, transitive].join("\n");
  }
  assert.throws(() => verifyConsumerSboms(npm), /forbidden dependency @near-js\/providers/);
});
