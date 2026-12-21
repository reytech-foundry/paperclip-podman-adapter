import test from "node:test";
import assert from "node:assert/strict";
import { createPodmanPlugin } from "../src/plugin.js";
import { FakePodman, createFakeHostFacts, RESTRICTED_CONFIG, RESTRICTED_NETNS_CONFIG, VALID_CONFIG } from "./support/fakes.js";

const ATTEMPT = "pc-eg-12345678";

function fakeEgress(options = {}) {
  const calls = { prepare: [], cleanup: [] };
  const prepared = options.prepared ?? {
    attemptId: ATTEMPT,
    bridgeName: ATTEMPT,
    ...(options.netns ? { attachMode: "netns", networkName: "host", netnsName: ATTEMPT } : {}),
    bridgeCreatedByAdapter: true,
    env: {
      HTTP_PROXY: `http://${ATTEMPT}:tok@10.88.0.1:3128`,
      HTTPS_PROXY: `http://${ATTEMPT}:tok@10.88.0.1:3128`,
      NO_PROXY: "127.0.0.1,localhost",
      NODE_USE_ENV_PROXY: "1"
    }
  };
  return {
    calls,
    egress: {
      async prepare(args) {
        calls.prepare.push(args);
        if (options.prepareError) throw options.prepareError;
        return prepared;
      },
      async cleanup(args) {
        calls.cleanup.push(args);
        if (options.cleanupError) throw options.cleanupError;
      }
    }
  };
}

function build(config, egressOptions) {
  const fake = new FakePodman();
  const egress = fakeEgress(egressOptions);
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts(),
    egress: egress.egress
  });
  return { fake, egress, hooks: plugin.definition, params: { driverKey: "paperclip-podman", config } };
}

test("restricted_egress prepares egress before create and injects the proxy env", async () => {
  const { fake, egress, hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-restricted" });
  assert.match(lease.providerLeaseId, /^podman:\/\//);

  assert.equal(egress.calls.prepare.length, 1);
  assert.equal(egress.calls.prepare[0].runId, "run-restricted");
  assert.equal(egress.calls.prepare[0].restrictedEgress.bridgeGateway, "10.88.0.1");

  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf("--network") + 1], ATTEMPT);
  assert.equal(create.argv[create.argv.indexOf("--dns") + 1], "0.0.0.0");
  // The proxy env must travel by value in an env-file: the create runs through
  // sudo + the root helper, which strip the process environment, so `-e NAME`
  // would arrive empty. The file keeps the token out of the argv.
  const envFlag = create.argv.indexOf("--env-file");
  assert.ok(envFlag >= 0, "missing --env-file");
  assert.ok(create.argv[envFlag + 1].endsWith("proxy.env"));
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"]) {
    assert.ok(create.envFile?.includes(`${name}=`), `env-file missing ${name}`);
    assert.ok(!isFlagPair(create.argv, "-e", name), `proxy env must not be passed as -e ${name}`);
  }
  assert.ok(create.envFile.includes(`HTTP_PROXY=http://${ATTEMPT}:tok@10.88.0.1:3128`));
  assert.ok(create.envFile.includes("NODE_USE_ENV_PROXY=1"));
});

test("release revokes the token and removes the attempt bridge", async () => {
  const { egress, hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-release" });
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...params,
    providerLeaseId: lease.providerLeaseId
  });
  assert.equal(receipt.state, "destroyed");
  assert.equal(egress.calls.cleanup.length, 1);
  assert.equal(egress.calls.cleanup[0].attemptId, ATTEMPT);
  assert.equal(egress.calls.cleanup[0].bridgeCreatedByAdapter, true);
});

test("destroy also cleans egress exactly once", async () => {
  const { egress, hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-destroy" });
  await hooks.onEnvironmentDestroyLease({ ...params, providerLeaseId: lease.providerLeaseId });
  await hooks.onEnvironmentDestroyLease({ ...params, providerLeaseId: lease.providerLeaseId });
  assert.equal(egress.calls.cleanup.length, 1);
});

test("the per-attempt identity is persisted as a container label", async () => {
  const { fake, hooks, params } = build(RESTRICTED_CONFIG);
  await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-label" });
  assert.equal(fake.labels.get("pc-run-label")?.["io.paperclip.podman.attempt"], ATTEMPT);
});

test("release force-removes and never calls a graceful stop that can hang", async () => {
  const { fake, hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-no-stop" });
  fake.calls.length = 0;
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...params,
    providerLeaseId: lease.providerLeaseId
  });
  assert.equal(receipt.state, "destroyed");
  assert.ok(fake.verbs().includes("rm"));
  assert.ok(!fake.verbs().includes("stop"));
});

test("release tears down egress even when container removal fails", async () => {
  const { fake, egress, hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-rm-fail" });
  fake.failOn("rm", { code: 1, stderr: "device busy" });
  await assert.rejects(
    hooks.onEnvironmentReleaseLease({ ...params, providerLeaseId: lease.providerLeaseId }),
    /podman rm failed/
  );
  assert.equal(egress.calls.cleanup.length, 1);
});

test("the lease metadata carries the attempt id for durable teardown", async () => {
  const { hooks, params } = build(RESTRICTED_CONFIG);
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-meta" });
  assert.equal(lease.metadata.attemptId, ATTEMPT);
});

test("release uses lease metadata to clean egress after the container is gone", async () => {
  const params = { driverKey: "paperclip-podman", config: RESTRICTED_CONFIG };
  const fake = new FakePodman();
  const hooksA = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts(),
    egress: fakeEgress().egress
  }).definition;
  const lease = await hooksA.onEnvironmentAcquireLease({ ...params, runId: "run-meta-gone" });
  fake.containers.delete("pc-run-meta-gone");

  const second = fakeEgress();
  const hooksB = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts(),
    egress: second.egress
  }).definition;
  const receipt = await hooksB.onEnvironmentReleaseLease({
    ...params,
    providerLeaseId: lease.providerLeaseId,
    leaseMetadata: lease.metadata
  });
  assert.equal(receipt.state, "destroyed");
  assert.equal(second.calls.cleanup.length, 1);
  assert.equal(second.calls.cleanup[0].attemptId, ATTEMPT);
});

test("release after a worker restart recovers the attempt label and cleans egress", async () => {
  const params = { driverKey: "paperclip-podman", config: RESTRICTED_CONFIG };
  const fake = new FakePodman();
  const first = fakeEgress();
  const hooksA = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts(),
    egress: first.egress
  }).definition;
  const lease = await hooksA.onEnvironmentAcquireLease({
    ...params,
    config: RESTRICTED_CONFIG,
    runId: "run-restart"
  });

  // A fresh worker has lost the in-memory egress map. The container label must
  // still let it tear down exactly this attempt's bridge and token.
  const second = fakeEgress();
  const hooksB = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts(),
    egress: second.egress
  }).definition;
  const receipt = await hooksB.onEnvironmentReleaseLease({
    ...params,
    config: RESTRICTED_CONFIG,
    providerLeaseId: lease.providerLeaseId
  });
  assert.equal(receipt.state, "destroyed");
  assert.equal(second.calls.cleanup.length, 1);
  assert.equal(second.calls.cleanup[0].attemptId, ATTEMPT);
  assert.equal(second.calls.cleanup[0].bridgeCreatedByAdapter, true);
});

test("none keeps --network none and never calls the egress path", async () => {
  const { fake, egress, hooks, params } = build(VALID_CONFIG);
  await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-none" });
  assert.equal(egress.calls.prepare.length, 0);
  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.equal(create.argv[create.argv.indexOf("--network") + 1], "none");
  assert.ok(!create.argv.includes("--dns"));
  // The normal rootless context keeps the pinned keep-id mapping.
  assert.equal(create.argv[create.argv.indexOf("--userns") + 1], "keep-id:uid=1000,gid=1000");
});

test("a restrictedEgress refusal creates no container and surfaces its typed code", async () => {
  const error = new Error("gate refused");
  error.code = "restricted_egress_policy_missing";
  const { fake, hooks, params } = build(RESTRICTED_CONFIG, { prepareError: error });
  await assert.rejects(
    hooks.onEnvironmentAcquireLease({ ...params, runId: "run-refused" }),
    (thrown) => thrown.code === "restricted_egress_policy_missing"
  );
  assert.ok(!fake.verbs().includes("create"));
});

test("a second concurrent attempt surfaces the serialization limit at acquire", async () => {
  const error = new Error(
    "restricted-egress attempts are serialized on this host: another attempt holds the reviewed sandbox gateway 10.88.0.1 (10.88.0.0/29); retry after it is released"
  );
  error.code = "restricted_egress_egress_busy";
  error.details = { reason: "another_attempt_bridge_exists", exitCode: 3 };
  const { fake, hooks, params } = build(RESTRICTED_CONFIG, { prepareError: error });
  await assert.rejects(
    hooks.onEnvironmentAcquireLease({ ...params, runId: "run-busy" }),
    (thrown) => {
      assert.equal(thrown.code, "restricted_egress_egress_busy");
      assert.match(thrown.message, /serialized/);
      assert.match(thrown.message, /10\.88\.0\.1/);
      return true;
    }
  );
  assert.ok(!fake.verbs().includes("create"), "a busy refusal must not create a container");
});

test("create failure after egress preparation tears the egress path down", async () => {
  const { fake, egress, hooks, params } = build(RESTRICTED_CONFIG);
  fake.failOn("create", { code: 125, stderr: "cannot create" });
  await assert.rejects(
    hooks.onEnvironmentAcquireLease({ ...params, runId: "run-create-fail" }),
    (thrown) => thrown.code === "create_failed"
  );
  assert.equal(egress.calls.cleanup.length, 1);
});

test("start failure tears down egress after removing the partial container", async () => {
  const { fake, egress, hooks, params } = build(RESTRICTED_CONFIG);
  fake.failOn("start", { code: 125, stderr: "cannot start" });
  await assert.rejects(
    hooks.onEnvironmentAcquireLease({ ...params, runId: "run-start-fail" }),
    (thrown) => thrown.code === "start_failed"
  );
  assert.ok(fake.verbs().includes("rm"));
  assert.equal(egress.calls.cleanup.length, 1);
});

test("netns attach uses --network host and runs create/start/exec through the helper", async () => {
  const { fake, hooks, params } = build(RESTRICTED_NETNS_CONFIG, { netns: true });
  const lease = await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-netns" });
  assert.match(lease.providerLeaseId, /^podman:\/\//);

  const create = fake.calls.find((call) => call.argv.includes("create"));
  assert.ok(create, "create call missing");
  // Wrapped: <helper> podman --netns <attempt> -- create ...
  assert.ok(create.argv.includes("podman"));
  assert.equal(create.argv[create.argv.indexOf("--netns") + 1], ATTEMPT);
  assert.equal(create.argv[create.argv.indexOf("--network") + 1], "host");
  assert.ok(!create.argv.includes("--dns"), "host networking must not set --dns");
  // The netns path pins the same keep-id mapping as every other profile so
  // the host service-owned config/secrets binds appear owned by container uid
  // 1000. The helper passes USER for the service account so the subordinate
  // range is mapped and crun's devpts mount succeeds.
  assert.equal(create.argv[create.argv.indexOf("--userns") + 1], "keep-id:uid=1000,gid=1000");
  assert.equal(create.argv[create.argv.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(create.argv.includes("--read-only"));
  const envFlag = create.argv.indexOf("--env-file");
  assert.ok(envFlag >= 0, "missing --env-file");
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"]) {
    assert.ok(create.envFile?.includes(`${name}=`), `env-file missing ${name}`);
    assert.ok(!isFlagPair(create.argv, "-e", name), `proxy env must not be passed as -e ${name}`);
  }

  const start = fake.calls.find((call) => call.argv.includes("start"));
  assert.ok(start, "start call missing");
  assert.equal(start.argv[start.argv.indexOf("--netns") + 1], ATTEMPT);

  await hooks.onEnvironmentExecute({
    ...params,
    lease: { providerLeaseId: lease.providerLeaseId },
    command: "true",
    args: [],
    env: { PAPERCLIP_BRIDGE_TOKEN: "bridge-secret", HOME: "/tmp/agent-home" }
  });
  const exec = fake.calls.find((call) => call.argv.includes("exec"));
  assert.ok(exec, "exec call missing");
  assert.equal(exec.argv[exec.argv.indexOf("--netns") + 1], ATTEMPT);
  // The helper resets the process environment, so a name-only `--env NAME`
  // would deliver an empty value (this dropped the callback bridge token and
  // failed the run). Per-exec values must travel by value in a private
  // --env-file, and must not appear on the argv.
  const execEnvFlag = exec.argv.indexOf("--env-file");
  assert.ok(execEnvFlag >= 0, "exec missing --env-file");
  assert.ok(exec.envFile?.includes("PAPERCLIP_BRIDGE_TOKEN=bridge-secret"), "exec env-file missing token");
  assert.ok(!isFlagPair(exec.argv, "--env", "PAPERCLIP_BRIDGE_TOKEN"), "token must not be name-only on argv");
  assert.ok(!exec.argv.some((arg) => arg.includes("bridge-secret")), "token must not appear on argv");
  // Reserved Podman-process vars stay explicit by value.
  assert.ok(isFlagPair(exec.argv, "--env", "HOME=/tmp/agent-home"));
});

test("netns attach leaves the bridge_name default untouched", async () => {
  const { fake, hooks, params } = build(RESTRICTED_CONFIG);
  await hooks.onEnvironmentAcquireLease({ ...params, runId: "run-legacy-attach" });
  const create = fake.calls.find((call) => call.argv[1] === "create");
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf("--network") + 1], ATTEMPT);
  assert.ok(!create.argv.includes("--netns"));
  assert.equal(create.argv[create.argv.indexOf("--userns") + 1], "keep-id:uid=1000,gid=1000");
});

function isFlagPair(argv, flag, value) {
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === flag && argv[i + 1] === value) return true;
  }
  return false;
}
