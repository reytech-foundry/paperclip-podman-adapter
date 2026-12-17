#!/usr/bin/env node
/**
 * Offline worker-load gate.
 *
 * Starts the real manifest entrypoint (`src/index.js`) the same way the
 * Paperclip host does: `node src/index.js` as a child process with an open
 * stdin pipe. Node's real ESM resolver is used — no test-only module hooks, no
 * PAPERCLIP_PACKAGES_ROOT, no NODE_PATH. The package directory must already
 * contain its vendored node_modules (see stage-sdk-deps.mjs / build-bundle.sh).
 *
 * The gate sends one JSON-RPC `initialize` request and requires a successful
 * response. A module that merely default-exports a plugin but never calls
 * `runWorker()` exits immediately with code 0 and fails the gate, which is the
 * regression this gate exists to catch.
 *
 * Usage: node scripts/verify-worker-load.mjs <environment-plugin-dir>
 * Exit 0 prints `worker-load:ok`; anything else fails the gate.
 */

import { spawn } from "node:child_process";
import path from "node:path";

const packageDir = process.argv[2];
if (!packageDir) {
  console.error("usage: verify-worker-load.mjs <environment-plugin-dir>");
  process.exit(2);
}

const packageRoot = path.resolve(packageDir);
const entry = path.join(packageRoot, "src", "index.js");
const requestId = "worker-load-initialize";
const timeoutMs = Number(process.env.WORKER_LOAD_TIMEOUT_MS ?? 15_000);

const env = { ...process.env };
delete env.PAPERCLIP_PACKAGES_ROOT;
delete env.NODE_OPTIONS;

const child = spawn(process.execPath, [entry], {
  cwd: packageRoot,
  env,
  stdio: ["pipe", "pipe", "pipe"]
});

let stdout = "";
let stderr = "";
child.stdin.on("error", () => {
  // EPIPE when the entrypoint exits early is reported via the exit handler.
});
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  check();
});
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

let settled = false;

// Stop the child and let Node flush stdout/stderr before exiting. A single
// unref'd guard forces exit only if some handle would otherwise keep us alive.
function finish(exitCode) {
  settled = true;
  try {
    child.stdin.end();
  } catch {
    // Already closed.
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already gone.
  }
  process.exitCode = exitCode;
  const guard = setTimeout(() => process.exit(exitCode), 1_000);
  guard.unref?.();
}

function fail(message) {
  if (settled) return;
  if (stderr) process.stderr.write(stderr);
  process.stderr.write(`worker-load: ${message}\n`);
  finish(1);
}

function succeed() {
  if (settled) return;
  process.stdout.write("worker-load:ok\n");
  finish(0);
}

function check() {
  if (settled) return;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // The worker sends a "log" notification during setup; only the response to
    // our initialize request proves the RPC host is running.
    if (!message || message.id !== requestId) continue;
    if (message.error) {
      fail(`initialize failed: ${JSON.stringify(message.error)}`);
      return;
    }
    if (message.result?.ok !== true) {
      fail(`initialize returned an unexpected result: ${JSON.stringify(message.result)}`);
      return;
    }
    succeed();
    return;
  }
}

const timer = setTimeout(() => {
  fail(`no initialize response within ${timeoutMs}ms`);
}, timeoutMs);
timer.unref?.();

child.once("error", (error) => fail(`failed to spawn entrypoint: ${error.message}`));

child.once("exit", (code, signal) => {
  if (settled) return;
  fail(`entrypoint exited before initialize (code=${code}, signal=${signal})`);
});

child.stdin.write(
  JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method: "initialize",
    params: { manifest: {}, config: {} }
  }) + "\n"
);
