import test from "node:test";
import assert from "node:assert/strict";
import { createPodmanPlugin } from "../src/plugin.js";
import { FakePodman, createFakeHostFacts, VALID_CONFIG } from "./support/fakes.js";

const params = {
  driverKey: "paperclip-podman",
  companyId: "company-1",
  environmentId: "environment-1",
  config: VALID_CONFIG,
  runId: "run-fail"
};

function build(options = {}) {
  const fake = new FakePodman(options);
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts()
  });
  return { fake, hooks: plugin.definition };
}

test("create failure leaves nothing to clean up", async () => {
  const { fake, hooks } = build();
  fake.failOn("create", { code: 125, stderr: "cannot create" });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "create_failed");
    return true;
  });
  assert.ok(!fake.verbs().includes("start"));
  assert.ok(!fake.verbs().includes("rm"));
  assert.equal(fake.containers.size, 0);
});

test("start failure removes the partial container", async () => {
  const { fake, hooks } = build();
  fake.failOn("start", { code: 125, stderr: "cannot start" });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "start_failed");
    return true;
  });
  assert.ok(fake.verbs().includes("rm"));
  assert.equal(fake.containers.size, 0);
});

test("create failure folds the engine diagnostic into the message, credentials redacted", async () => {
  const { fake, hooks } = build();
  fake.failOn("create", {
    code: 125,
    stderr: "Error: creating storage http://attempt:sekret@10.88.0.1:3128 broke\nproxy_token=abcdef"
  });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "create_failed");
    assert.match(error.message, /podman create failed/);
    assert.match(error.message, /creating storage/);
    assert.match(error.message, /podman exit 125/);
    assert.doesNotMatch(error.message, /sekret/);
    assert.doesNotMatch(error.message, /abcdef/);
    return true;
  });
});

test("start failure folds the engine diagnostic into the message", async () => {
  const { fake, hooks } = build();
  fake.failOn("start", {
    code: 125,
    stderr: "Error: creating container storage: permission denied"
  });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "start_failed");
    assert.match(error.message, /permission denied/);
    assert.match(error.message, /podman exit 125/);
    return true;
  });
  assert.equal(fake.containers.size, 0);
});

test("benign cgroup warnings are stripped so the real start error survives", async () => {
  const { fake, hooks } = build();
  fake.failOn("start", {
    code: 125,
    stderr: [
      'time="2026-12-05T09:46:51Z" level=warning msg="The cgroupv2 manager is set to systemd but there is no systemd user session available"',
      'time="2026-12-05T09:46:51Z" level=warning msg="For using systemd, you may need to log in using a user session"',
      'time="2026-12-05T09:46:51Z" level=warning msg="Alternatively, you can enable lingering with: `loginctl enable-linger 999` (possibly as root)"',
      'time="2026-12-05T09:46:51Z" level=warning msg="Falling back to --cgroup-manager=cgroupfs"',
      "Error: crun: cannot set user namespace: Operation not permitted"
    ].join("\n")
  });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "start_failed");
    assert.match(error.message, /cannot set user namespace/);
    assert.doesNotMatch(error.message, /level=warning/);
    assert.doesNotMatch(error.message, /Falling back to --cgroup-manager/);
    return true;
  });
  assert.equal(fake.containers.size, 0);
});

test("a created-but-not-running container is removed, not leaked", async () => {
  const { fake, hooks } = build();
  fake.failOn("inspect", { code: 0, stdout: "created\n" });
  await assert.rejects(hooks.onEnvironmentAcquireLease(params), (error) => {
    assert.equal(error.code, "not_running");
    return true;
  });
  assert.ok(fake.verbs().includes("rm"));
  assert.equal(fake.containers.size, 0);
});

test("acquire with invalid config never calls Podman", async () => {
  const { fake, hooks } = build();
  await assert.rejects(
    hooks.onEnvironmentAcquireLease({ ...params, config: { ...VALID_CONFIG, image: "ghcr.io/x/y:latest" } }),
    (error) => {
      assert.equal(error.code, "invalid_config");
      return true;
    }
  );
  assert.equal(fake.calls.length, 0);
});

test("stop failure surfaces the provider stop error and does not delete", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(params);
  fake.failOn("stop", { code: 1, stderr: "engine refused" });
  await assert.rejects(
    hooks.onEnvironmentStopLease({ ...params, providerLeaseId: lease.providerLeaseId }),
    (error) => {
      assert.equal(error.name, "PluginEnvironmentStopError");
      assert.equal(error.failure.reason, "resource_unrecoverable");
      return true;
    }
  );
  assert.ok(!fake.verbs().includes("rm"));
  assert.equal(fake.containers.get("pc-run-fail"), "running");
});

test("release treats a missing container as already gone", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(params);
  fake.containers.delete("pc-run-fail");
  const receipt = await hooks.onEnvironmentReleaseLease({
    ...params,
    providerLeaseId: lease.providerLeaseId
  });
  assert.equal(receipt.state, "destroyed");
});

test("direct podman calls carry the rootless session dir so teardown can signal the sandbox", async () => {
  // The plugin host spawns the worker with a stripped env (no HOME/XDG_RUNTIME_DIR).
  // The reviewed bridge helper sets XDG_RUNTIME_DIR for create/start, so every
  // engine call made outside the helper must carry the same session dir or Podman
  // fails to stop the sandbox ("operation not permitted") and wedges it in
  // `stopping`. Pin it from config.runtimeDir on both create and teardown.
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(params);
  await hooks.onEnvironmentReleaseLease({ ...params, providerLeaseId: lease.providerLeaseId });
  for (const verb of ["create", "start", "rm"]) {
    const call = fake.calls.find((candidate) => candidate.argv[1] === verb);
    assert.ok(call, `${verb} was called`);
    assert.equal(call.options.hostEnv?.XDG_RUNTIME_DIR, VALID_CONFIG.runtimeDir, `${verb} pins XDG_RUNTIME_DIR`);
  }
});

test("remove failure during release is reported, not swallowed", async () => {
  const { fake, hooks } = build();
  const lease = await hooks.onEnvironmentAcquireLease(params);
  fake.failOn("rm", { code: 1, stderr: "device busy" });
  await assert.rejects(
    hooks.onEnvironmentReleaseLease({ ...params, providerLeaseId: lease.providerLeaseId }),
    /podman rm failed/
  );
});

test("invalid lease id and null stop are refused", async () => {
  const { hooks } = build();
  await assert.rejects(
    hooks.onEnvironmentStopLease({ ...params, providerLeaseId: "podman://../escape" }),
    /invalid container name|not a Podman lease/
  );
  await assert.rejects(
    hooks.onEnvironmentStopLease({ ...params, providerLeaseId: null }),
    (error) => {
      assert.equal(error.name, "PluginEnvironmentStopError");
      return true;
    }
  );
});
