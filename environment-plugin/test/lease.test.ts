import test from "node:test";
import assert from "node:assert/strict";
import { createPodmanPlugin } from "../src/plugin.js";
import { PINNED_RUNTIME_IMAGE } from "../src/config.js";
import { FakePodman, createFakeHostFacts, FULL_LEASE_METADATA, VALID_CONFIG } from "./support/fakes.js";

function build(options = {}) {
  const fake = new FakePodman(options);
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts()
  });
  return { fake, plugin, hooks: plugin.definition };
}

const leaseParams = {
  driverKey: "paperclip-podman",
  companyId: "company-1",
  environmentId: "environment-1",
  config: VALID_CONFIG,
  runId: "run-123"
};

test("validate hook returns the normalized restricted profile", async () => {
  const { hooks } = build();
  const result = await hooks.onEnvironmentValidateConfig({ driverKey: "paperclip-podman", config: VALID_CONFIG });
  assert.equal(result.ok, true, result.errors?.join("; "));
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
});

test("probe reads podman info and the staged image without pulling", async () => {
  const { fake, hooks } = build();
  const result = await hooks.onEnvironmentProbe({
    driverKey: "paperclip-podman",
    companyId: "company-1",
    environmentId: "environment-1",
    config: VALID_CONFIG
  });
  assert.equal(result.ok, true);
  assert.equal(result.metadata.rootless, true);
  assert.deepEqual(fake.verbs(), ["version", "info", "image-inspect"]);
  assert.ok(!fake.verbs().includes("pull"));
  assert.ok(!fake.verbs().includes("run"));
});

test("probe fails closed when the image is not staged", async () => {
  const { fake, hooks } = build({ imageStaged: false });
  const result = await hooks.onEnvironmentProbe({
    driverKey: "paperclip-podman",
    companyId: "company-1",
    environmentId: "environment-1",
    config: VALID_CONFIG
  });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, "image_not_staged");
  assert.ok(!fake.verbs().includes("pull"));
});

test("probe fails closed when Podman is rootful", async () => {
  const { hooks } = build({ rootless: false });
  const result = await hooks.onEnvironmentProbe({
    driverKey: "paperclip-podman",
    companyId: "company-1",
    environmentId: "environment-1",
    config: VALID_CONFIG
  });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, "podman_not_rootless");
});

test("acquire creates one container with the full restricted argv", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  assert.match(lease.providerLeaseId, /^podman:\/\/pc-run-123$/);
  assert.equal(lease.metadata.image, PINNED_RUNTIME_IMAGE);
  assert.equal(fake.containers.get("pc-run-123"), "running");

  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.ok(create);
  const argv = create.argv;
  assert.equal(argv[argv.indexOf("--network") + 1], "none");
  assert.equal(argv[argv.indexOf("--cap-drop") + 1], "ALL");
  assert.equal(argv[argv.indexOf("--userns") + 1], "keep-id:uid=1000,gid=1000");
  assert.ok(argv.includes("--read-only"));
  assert.ok(argv.includes("no-new-privileges"));
  assert.ok(argv.includes(PINNED_RUNTIME_IMAGE));
  // The driver never adds a read-write or arbitrary volume. The only volumes permitted
  // are the per-agent read-only activation binds (one agent's own
  // config/secrets tree mapped onto the flat bridge paths), and only when that
  // agent's tree is staged on this host. The shared flat trees must never be
  // bound directly, or one sandbox could read every sibling agent's key.
  const allowedVolume = /^\/run\/paperclip\/agents\/[A-Za-z0-9][A-Za-z0-9._-]*\/(?:config|secrets):\/run\/paperclip\/(?:config|secrets):ro$/;
  const unexpectedVolumes = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--volume" && !allowedVolume.test(argv[i + 1])) {
      unexpectedVolumes.push(argv[i + 1]);
    }
  }
  assert.deepEqual(unexpectedVolumes, []);
  assert.ok(!argv.includes("-v"));
  assert.ok(!argv.includes("--privileged"));
  assert.ok(!argv.includes("--mount"));
  assert.ok(argv.includes(`/workspace:rw,nosuid,nodev,size=4096m,mode=1777`));
  assert.ok(argv.includes(`/tmp:rw,nosuid,nodev,size=64m`));
  // The image bakes HOME=/tmp with root-owned .local/.cache dirs that Podman
  // copies into the tmpfs; the sandbox user cannot write them. The container
  // must start with a home it can create itself.
  const envValues = new Map();
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === "--env" && argv[i + 1].includes("=")) {
      const [key, ...rest] = argv[i + 1].split("=");
      envValues.set(key, rest.join("="));
    }
  }
  assert.equal(envValues.get("HOME"), "/tmp/agent-home");
  assert.equal(envValues.get("XDG_DATA_HOME"), "/tmp/agent-home/.local/share");
  assert.equal(envValues.get("XDG_CACHE_HOME"), "/tmp/agent-home/.cache");
});

test("release force-removes the exact container without a hang-prone stop", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata
  });
  assert.deepEqual(receipt, { providerLeaseId: lease.providerLeaseId, state: "destroyed" });
  assert.equal(fake.containers.has("pc-run-123"), false);
  assert.deepEqual(fake.verbs().slice(-2), ["label-inspect", "rm"]);
  assert.ok(!fake.verbs().includes("stop"));
});

test("stop retains the stopped container", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const receipt = await hooks.onEnvironmentStopLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata
  });
  assert.deepEqual(receipt, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
  assert.equal(fake.containers.get("pc-run-123"), "exited");
  assert.ok(!fake.verbs().includes("rm"));
});

test("release with stop_and_retain does not delete", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    resourceDisposition: "stop_and_retain"
  });
  assert.equal(receipt.state, "stopped");
  assert.equal(fake.containers.get("pc-run-123"), "exited");
  assert.ok(!fake.verbs().includes("rm"));
});

test("inspect distinguishes active, stopped and destroyed", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const active = await hooks.onEnvironmentInspectLease({ ...leaseParams, providerLeaseId: lease.providerLeaseId });
  assert.equal(active.state, "active");

  fake.containers.set("pc-run-123", "exited");
  const stopped = await hooks.onEnvironmentInspectLease({ ...leaseParams, providerLeaseId: lease.providerLeaseId });
  assert.equal(stopped.state, "stopped");

  fake.containers.delete("pc-run-123");
  const destroyed = await hooks.onEnvironmentInspectLease({ ...leaseParams, providerLeaseId: lease.providerLeaseId });
  assert.equal(destroyed.state, "destroyed");
});

test("destroy is idempotent for an already absent container", async () => {
  const { hooks } = build();
  const receipt = await hooks.onEnvironmentDestroyLease({
    ...leaseParams,
    providerLeaseId: "podman://pc-missing"
  });
  assert.deepEqual(receipt, { providerLeaseId: "podman://pc-missing", state: "destroyed" });
});

test("destroy accepts the full host lease record rebuilt from lease metadata", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const receipt = await hooks.onEnvironmentDestroyLease({
    ...leaseParams,
    config: FULL_LEASE_METADATA,
    providerLeaseId: lease.providerLeaseId
  });
  assert.deepEqual(receipt, { providerLeaseId: lease.providerLeaseId, state: "destroyed" });
  assert.equal(fake.containers.has("pc-run-123"), false);
  assert.deepEqual(fake.verbs().slice(-2), ["label-inspect", "rm"]);
});

test("destroy with the full host lease record is idempotent for an absent container", async () => {
  const { hooks } = build();
  const providerLeaseId = "podman://pc-missing";
  const receipt = await hooks.onEnvironmentDestroyLease({
    ...leaseParams,
    config: FULL_LEASE_METADATA,
    providerLeaseId
  });
  assert.deepEqual(receipt, { providerLeaseId, state: "destroyed" });
});

test("execute runs the command inside the lease container", async () => {
  const { fake, hooks } = build();
  fake.options.execResult = { code: 0, stdout: "hello\n", stderr: "", timedOut: false };
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const result = await hooks.onEnvironmentExecute({
    ...leaseParams,
    lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata },
    command: "uname",
    args: ["-s"],
    env: { LANG: "C" },
    timeoutMs: 5000
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "hello\n");
  const exec = fake.calls.find((call) => call.argv[1] === "exec");
  assert.ok(exec.argv.includes("--env"));
  assert.ok(exec.argv.includes("LANG"));
  assert.ok(!exec.argv.some((arg) => arg.includes("LANG=C")), "env values must stay off argv");
  assert.equal(exec.options.env.LANG, "C");
  assert.equal(exec.argv[exec.argv.length - 2], "uname");
});

test("execute attaches stdin with -i so sandbox workspace sync scripts are delivered", async () => {
  const { fake, hooks } = build();
  fake.options.execResult = { code: 0, stdout: "{\"uploaded\":true}\n", stderr: "", timedOut: false };
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const script = "echo hello from stdin\n";
  const result = await hooks.onEnvironmentExecute({
    ...leaseParams,
    lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata },
    command: "/bin/sh",
    args: ["-s"],
    stdin: script,
    timeoutMs: 5000
  });
  assert.equal(result.exitCode, 0);
  const exec = fake.calls.filter((call) => call.argv[1] === "exec").at(-1);
  assert.ok(exec, "an exec call must be recorded");
  assert.ok(exec.argv.includes("-i"), "podman exec must attach stdin");
  assert.equal(exec.options.stdin, script, "the sync script must be passed on stdin");
});

test("realizeWorkspace creates the in-container cwd", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const result = await hooks.onEnvironmentRealizeWorkspace({
    ...leaseParams,
    lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata },
    workspace: { remotePath: "/workspace/repo" }
  });
  assert.equal(result.cwd, "/workspace/repo");
  const exec = fake.calls.filter((call) => call.argv[1] === "exec").at(-1);
  assert.ok(exec);
  assert.ok(exec.argv.join(" ").includes("/workspace/repo"));
  assert.ok(exec.argv.join(" ").includes("mkdir -p"));
});

test("rejects a foreign providerLeaseId", async () => {
  const { hooks } = build();
  await assert.rejects(
    hooks.onEnvironmentInspectLease({ ...leaseParams, providerLeaseId: "docker://other" }),
    /not a Podman lease/
  );
});

test("prompt-cancel uses SIGKILL so an active workload stops instead of draining", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  const receipt = await hooks.onEnvironmentStopLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata,
    cancelActiveWork: true
  });
  assert.deepEqual(receipt, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
  assert.equal(fake.containers.get("pc-run-123"), "exited");
  const kill = fake.calls.find((call) => call.argv[1] === "kill");
  assert.ok(kill, "cancelActiveWork must terminate the container, not request a graceful stop");
  assert.equal(kill.argv[kill.argv.indexOf("--signal") + 1], "KILL");
  assert.ok(!fake.verbs().includes("stop"));
  assert.ok(!fake.verbs().includes("rm"));
});

test("cancel→teardown: release with cancelActiveWork frees the lease after the kill path", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(leaseParams);
  await hooks.onEnvironmentStopLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata,
    cancelActiveWork: true
  });
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...leaseParams,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata,
    resourceDisposition: "destroy",
    cancelActiveWork: true
  });
  assert.deepEqual(receipt, { providerLeaseId: lease.providerLeaseId, state: "destroyed" });
  assert.equal(fake.containers.has("pc-run-123"), false);
  assert.ok(fake.verbs().includes("kill"));
  assert.ok(fake.verbs().includes("rm"));
});
