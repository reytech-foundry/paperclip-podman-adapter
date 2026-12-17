import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPodmanPlugin, activationBindDirs } from "../src/plugin.js";
import { buildCreateArgv } from "../src/podman.js";
import { buildRollbackAgentPatch } from "../src/rollback.js";
import { FakePodman, createFakeHostFacts, VALID_CONFIG } from "./support/fakes.js";

const leaseParams = {
  driverKey: "paperclip-podman",
  companyId: "company-1",
  environmentId: "environment-1",
  config: VALID_CONFIG,
  runId: "run-sec"
};

function build(options = {}) {
  const fake = new FakePodman(options);
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts()
  });
  return { fake, hooks: plugin.definition };
}

test("create argv pins --pull=never so acquire fails closed instead of pulling", async () => {
  const { fake, hooks } = build();
  await hooks.onEnvironmentAcquireLease(leaseParams);
  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf("--pull") + 1], "never");
  assert.ok(!fake.verbs().includes("pull"));
});

test("create argv omits --cgroup-parent rejected by the cgroupfs fallback", async () => {
  const { fake, hooks } = build();
  await hooks.onEnvironmentAcquireLease(leaseParams);
  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.ok(create);
  assert.ok(!create.argv.includes("--cgroup-parent"));
  for (const flag of ["--network", "--userns", "--cap-drop", "--security-opt", "--read-only"]) {
    assert.ok(create.argv.includes(flag), flag);
  }
});

test("acquire refuses a rootful engine before create", async () => {
  const { fake, hooks } = build({ rootless: false });
  await assert.rejects(hooks.onEnvironmentAcquireLease(leaseParams), (error) => {
    assert.equal(error.code, "podman_not_rootless");
    return true;
  });
  assert.ok(!fake.verbs().includes("create"));
  assert.equal(fake.containers.size, 0);
});

test("acquire refuses an unstaged image before create", async () => {
  const { fake, hooks } = build({ imageStaged: false });
  await assert.rejects(hooks.onEnvironmentAcquireLease(leaseParams), (error) => {
    assert.equal(error.code, "image_not_staged");
    return true;
  });
  assert.ok(!fake.verbs().includes("create"));
});

test("acquire refuses a binary that is not Podman", async () => {
  const { fake, hooks } = build({ version: "something else 1.0\n" });
  await assert.rejects(hooks.onEnvironmentAcquireLease(leaseParams), (error) => {
    assert.equal(error.code, "podman_binary_invalid");
    return true;
  });
  assert.ok(!fake.verbs().includes("create"));
});

test("acquire refuses an image whose digest is not the pinned digest", async () => {
  const { fake, hooks } = build({ imageDigest: `sha256:${"0".repeat(64)}` });
  await assert.rejects(hooks.onEnvironmentAcquireLease(leaseParams), (error) => {
    assert.equal(error.code, "image_digest_mismatch");
    return true;
  });
  assert.ok(!fake.verbs().includes("create"));
});

test("acquire returns no expiresAt because the provider does not enforce one", async () => {
  const { hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease({
    ...leaseParams,
    requestedExpiresAt: new Date(Date.now() + 60_000).toISOString()
  });
  assert.equal(lease.expiresAt, undefined);
});

test("remove refuses a container without the managed ownership label", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  fake.labels.delete("pc-run-sec");
  await assert.rejects(
    hooks.onEnvironmentReleaseLease({ ...leaseParams, providerLeaseId: lease.providerLeaseId }),
    (error) => {
      assert.equal(error.code, "unmanaged_container");
      return true;
    }
  );
  assert.ok(!fake.verbs().includes("rm"));
  // Release no longer issues a graceful stop first (that can hang on this
  // runtime), but the unmanaged container must still exist and be untouched.
  assert.ok(fake.containers.has("pc-run-sec"));
});

test("activation binds map the agent's own trees onto the flat paths", () => {
  const binds = [
    { source: "/run/paperclip/agents/a", target: "/run/paperclip/config" },
    { source: "/run/paperclip/agents/a", target: "/run/paperclip/secrets" }
  ];
  const argv = buildCreateArgv(VALID_CONFIG, {
    containerName: "pc-run-bind",
    labels: { driverKey: "paperclip-podman", runId: "run-bind" },
    activationBinds: binds
  });
  const volumes = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--volume") volumes.push(argv[i + 1]);
  }
  assert.deepEqual(volumes, [
    "/run/paperclip/agents/a:/run/paperclip/config:ro",
    "/run/paperclip/agents/a:/run/paperclip/secrets:ro"
  ]);
});

test("adds no activation binds when none are staged", () => {
  const argv = buildCreateArgv(VALID_CONFIG, {
    containerName: "pc-run-nobind",
    labels: { driverKey: "paperclip-podman", runId: "run-nobind" }
  });
  assert.ok(!argv.includes("--volume"));
});

test("binds only the calling agent's staged tree", () => {
  const root = mkdtempSync(join(tmpdir(), "pc-bind-"));
  const mine = join(root, "agents", "agent-a");
  const sibling = join(root, "agents", "agent-b");
  for (const base of [mine, sibling]) {
    mkdirSync(join(base, "config"), { recursive: true, mode: 0o755 });
    mkdirSync(join(base, "secrets"), { recursive: true, mode: 0o711 });
    writeFileSync(join(base, "secrets", "own.key"), "k", { mode: 0o600 });
  }
  try {
    assert.deepEqual(activationBindDirs(root, "agent-a"), [
      { source: join(mine, "config"), target: join(root, "config") },
      { source: join(mine, "secrets"), target: join(root, "secrets") }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails closed on a missing, unsafe or unstaged agent id", () => {
  const root = mkdtempSync(join(tmpdir(), "pc-bind-"));
  mkdirSync(join(root, "agents", "agent-a", "secrets"), { recursive: true });
  try {
    assert.deepEqual(activationBindDirs(root, undefined), []);
    assert.deepEqual(activationBindDirs(root, "../agent-a"), []);
    assert.deepEqual(activationBindDirs(root, "agent-a/../agent-b"), []);
    assert.deepEqual(activationBindDirs(root, "agent-a"), [
      { source: join(root, "agents", "agent-a", "secrets"), target: join(root, "secrets") }
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses a symlinked tree that escapes the agent dir", () => {
  const root = mkdtempSync(join(tmpdir(), "pc-bind-"));
  const mine = join(root, "agents", "agent-a");
  const sibling = join(root, "agents", "agent-b");
  mkdirSync(join(sibling, "secrets"), { recursive: true });
  mkdirSync(mine, { recursive: true });
  symlinkSync(join(sibling, "secrets"), join(mine, "secrets"));
  try {
    assert.deepEqual(activationBindDirs(root, "agent-a"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback restores a prior null binding", () => {
  assert.deepEqual(buildRollbackAgentPatch(null), { defaultEnvironmentId: null });
  assert.deepEqual(buildRollbackAgentPatch(undefined), { defaultEnvironmentId: null });
});

test("rollback restores a prior non-null binding", () => {
  assert.deepEqual(buildRollbackAgentPatch("env-prior-1"), {
    defaultEnvironmentId: "env-prior-1"
  });
});
