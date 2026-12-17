import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import { manifest, DRIVER_KEY } from "../src/manifest.js";

const here = path.dirname(fileURLToPath(import.meta.url));

test("manifest validates against the installed host schema", () => {
  const parsed = pluginManifestV1Schema.parse(manifest);
  assert.equal(parsed.id, "paperclip.podman-environment");
  assert.equal(parsed.apiVersion, 1);
  assert.deepEqual(parsed.capabilities, ["environment.drivers.register", "events.subscribe"]);
  assert.equal(parsed.entrypoints.worker, "src/index.js");
});

test("packaged plugin.manifest.json matches the runtime manifest", () => {
  const onDisk = JSON.parse(fs.readFileSync(path.join(here, "..", "plugin.manifest.json"), "utf8"));
  assert.deepEqual(onDisk, JSON.parse(JSON.stringify(manifest)));
});

test("declares one sandbox_provider driver with no widening capabilities", () => {
  const [driver] = manifest.environmentDrivers;
  assert.equal(driver.driverKey, DRIVER_KEY);
  assert.equal(driver.kind, "sandbox_provider");
  assert.equal(driver.supportsReusableLeases, false);
  assert.deepEqual(driver.sandboxCapabilities, {
    reusableLeases: false,
    nativeSyncIn: false,
    nativeSyncOut: false,
    persistentProcessSessions: false,
    independentControlCommands: false,
    incrementalSessionOutput: false,
    concurrentSyncOperations: false,
    duplexCommandStream: false,
    runnerWebSocketIngress: false
  });
  assert.deepEqual(driver.configSchema.required, ["image", "runtimeDir", "cgroupRoot"]);
});

test("config schema forces the digest-pinned image and no host mounts", () => {
  const schema = manifest.environmentDrivers[0].configSchema;
  assert.equal(schema.properties.image.pattern, "^[^@\\s]+@sha256:[a-f0-9]{64}$");
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.networkMode.enum[0], "none");
  assert.equal(schema.properties.hostMounts, undefined);
});

test("package.json paperclipPlugin.manifest resolves the installable manifest", async () => {
  const packageRoot = path.join(here, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const manifestRelPath = pkg.paperclipPlugin?.manifest;
  assert.equal(typeof manifestRelPath, "string", "package.json must declare paperclipPlugin.manifest");
  const manifestPath = path.resolve(packageRoot, manifestRelPath);
  assert.ok(fs.existsSync(manifestPath), `manifest path does not exist: ${manifestPath}`);
  const mod = await import(pathToFileURL(manifestPath).href);
  const parsed = pluginManifestV1Schema.parse(mod.default ?? mod);
  assert.equal(parsed.id, "paperclip.podman-environment");
  assert.equal(parsed.environmentDrivers.length, 1);
  assert.equal(parsed.environmentDrivers[0].kind, "sandbox_provider");
  assert.ok(parsed.capabilities.includes("environment.drivers.register"));
});
