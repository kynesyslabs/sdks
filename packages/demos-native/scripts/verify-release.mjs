import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { assertAllowedDependency, verifyConsumerSboms } from "./verify-consumer-sboms.mjs";

const packageRoot = new URL("../", import.meta.url);
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "npm_execpath is required");

function npm(args, cwd = packageRoot) {
  return execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const evidenceDirectory = process.env.DEMOS_NATIVE_RELEASE_EVIDENCE;
function recordEvidence(filename, report) {
  if (!evidenceDirectory) return;
  mkdirSync(evidenceDirectory, { recursive: true });
  writeFileSync(join(evidenceDirectory, filename), JSON.stringify(report, null, 2) + "\n");
}

function verifyAudit(cwd, filename) {
  const result = spawnSync(process.execPath, [npmCli, "audit", "--omit=dev", "--json"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  // npm exits nonzero for findings while still returning the audit report.
  const report = JSON.parse(result.stdout);
  recordEvidence(filename, report);
  assert.equal(result.status, 0, `npm audit failed for ${filename}`);
  assert.equal(report.metadata.vulnerabilities.total, 0, "production audit must be clean");
}

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url)));
for (const [location, metadata] of Object.entries(lock.packages ?? {})) {
  const name = metadata.name ?? location.split("node_modules/").at(-1) ?? "";
  assertAllowedDependency(name, location);
  for (const value of Object.values(metadata.dependencies ?? {})) {
    assert.doesNotMatch(
      String(value),
      /^(?:git\+|git:|github:|https?:\/\/github\.com\/)/,
      `Git dependency at ${location}`,
    );
  }
}

verifyAudit(packageRoot, "package-audit.json");

const packDirectory = mkdtempSync(join(tmpdir(), "demos-native-pack-"));
const packed = JSON.parse(npm([
  "pack",
  "--json",
  "--pack-destination",
  packDirectory,
]));
assert.equal(packed.length, 1);
const entry = packed[0];
for (const file of entry.files) {
  assert.doesNotMatch(file.path, /(?:^|\/)(?:src|test|scripts|node_modules)(?:\/|$)/);
  assert.doesNotMatch(file.path, /\.map$/);
}

const consumer = mkdtempSync(join(tmpdir(), "demos-native-consumer-"));
writeFileSync(join(consumer, "package.json"), JSON.stringify({
  name: "demos-native-release-consumer",
  version: "0.0.0", // npm needs a version to identify the CycloneDX root component.
  private: true,
  type: "module",
}));
npm([
  "install",
  "--omit=dev",
  "--engine-strict",
  "--ignore-scripts",
  join(packDirectory, entry.filename),
], consumer);
verifyConsumerSboms((args) => npm(args, consumer), recordEvidence);
verifyAudit(consumer, "audit.json");
const smokeModule = join(consumer, "smoke.mjs");
writeFileSync(smokeModule, [
  'import { Demos, StorageProgram } from "@demosnetwork/demos-native";',
  'import { verifyCanonicalChannelMessage } from "@demosnetwork/demos-native/channel-codec";',
  'import { L2PSMessagingPeer } from "@demosnetwork/demos-native/messaging";',
  "export { Demos, StorageProgram, L2PSMessagingPeer, verifyCanonicalChannelMessage };",
].join("\n"));
const installed = await import(smokeModule);
assert.equal(typeof installed.Demos, "function");
assert.equal(typeof installed.StorageProgram, "function");
assert.equal(typeof installed.L2PSMessagingPeer, "function");
assert.equal(typeof installed.verifyCanonicalChannelMessage, "function");

const typecheck = join(consumer, "typecheck");
cpSync(new URL("../test/packed-consumer/", import.meta.url), typecheck, { recursive: true });
const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
execFileSync(process.execPath, [tsc, "-p", typecheck], {
  stdio: "inherit",
});

process.stdout.write(JSON.stringify({
  schema: "demos-native-release-verification/v1",
  package: entry.id,
  tarballFiles: entry.entryCount,
  tarballBytes: entry.size,
  unpackedBytes: entry.unpackedSize,
  productionAuditFindings: 0,
  cleanConsumer: true,
  engineStrict: true,
  physicalSbom: true,
  lockSbom: true,
  dependencyDeny: true,
}) + "\n");
