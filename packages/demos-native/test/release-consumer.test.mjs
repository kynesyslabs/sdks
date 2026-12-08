import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("retains a failed npm audit report and blocks further release checks", (t) => {
  const root = mkdtempSync(join(tmpdir(), "native-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, "npm.cjs");
  const report = { metadata: { vulnerabilities: { total: 1 } } };
  writeFileSync(cli, `console.log(${JSON.stringify(JSON.stringify(report))}); process.exitCode = 1;`);
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL("../scripts/verify-release.mjs", import.meta.url)),
  ], {
    env: { ...process.env, npm_execpath: cli, DEMOS_NATIVE_RELEASE_EVIDENCE: root },
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /npm audit failed for package-audit.json/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "package-audit.json"))), report);
});
