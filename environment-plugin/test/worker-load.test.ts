import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.join(here, "..");

// Build a throwaway package with the vendored runtime closure, mirroring a
// local-path bundle install (no dependency install happens at install time).
function stagePackage(prefix) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const pkg = path.join(temp, "environment-plugin");
  fs.cpSync(path.join(packageRoot, "src"), path.join(pkg, "src"), { recursive: true });
  fs.copyFileSync(path.join(packageRoot, "package.json"), path.join(pkg, "package.json"));

  const stage = spawnSync(
    process.execPath,
    [path.join(packageRoot, "scripts", "stage-sdk-deps.mjs"), path.join(pkg, "node_modules")],
    { encoding: "utf8" }
  );
  assert.equal(stage.status, 0, stage.stderr);
  return { temp, pkg };
}

// Proves the vendored bundle layout loads with Node's real ESM resolver and no
// test-only `registerHooks` resolver. Guards the finding that a
// local-path install ships no node_modules and fails at worker import.
test("worker loads from a vendored node_modules with the real ESM resolver", () => {
  const { temp, pkg } = stagePackage("pc-worker-load-");
  try {
    const verify = spawnSync(
      process.execPath,
      [path.join(packageRoot, "scripts", "verify-worker-load.mjs"), pkg],
      { encoding: "utf8", env: { ...process.env, PAPERCLIP_PACKAGES_ROOT: "" } }
    );
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /worker-load:ok/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// acceptance: `node src/index.js` with an open stdin must stay alive
// waiting for RPC instead of evaluating and exiting 0.
test("worker entrypoint stays alive with an open stdin pipe", async () => {
  const { temp, pkg } = stagePackage("pc-worker-alive-");
  try {
    const child = spawn(process.execPath, [path.join(pkg, "src", "index.js")], {
      cwd: pkg,
      stdio: ["pipe", "pipe", "pipe"]
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 750));
      assert.equal(
        child.exitCode,
        null,
        "entrypoint exited instead of waiting for RPC on open stdin"
      );
      assert.equal(child.signalCode, null);
    } finally {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// The hardened gate must reject the pre-fix shape: a default export with no
// `runWorker()` call. Otherwise the original regression could ship again.
test("gate rejects an entrypoint that never starts the worker RPC host", () => {
  const { temp, pkg } = stagePackage("pc-worker-dead-");
  try {
    fs.writeFileSync(
      path.join(pkg, "src", "index.js"),
      [
        'import { createPodmanPlugin } from "./plugin.js";',
        "const plugin = createPodmanPlugin();",
        "export default plugin;",
        ""
      ].join("\n")
    );

    const verify = spawnSync(
      process.execPath,
      [path.join(packageRoot, "scripts", "verify-worker-load.mjs"), pkg],
      { encoding: "utf8", timeout: 30_000 }
    );
    assert.notEqual(verify.status, 0, "verify-worker-load accepted a dead entrypoint");
    assert.doesNotMatch(verify.stdout, /worker-load:ok/);
    assert.match(verify.stderr, /exited before initialize/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
