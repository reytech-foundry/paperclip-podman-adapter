import test from "node:test";
import assert from "node:assert/strict";
import {
  createRealBridgeInspector,
  createRestrictedEgress,
  createTcpProbe,
  deriveAttemptId,
  RESTRICTED_EGRESS_ERRORS
} from "../src/egress.js";
import { VALID_RESTRICTED_EGRESS } from "./support/fakes.js";

function restrictedEgress(overrides = {}) {
  return { ...VALID_RESTRICTED_EGRESS, ...overrides };
}

function makeDeps(options = {}) {
  const state = {
    bridgeExists: options.bridgeExists ?? false,
    bridgeInternal: options.bridgeInternal ?? true,
    gateway: options.gateway ?? "10.88.0.1",
    token: options.token ?? "tok_example",
    gateCode: options.gateCode ?? 0,
    tokenCode: options.tokenCode ?? 0,
    healthy: options.healthy ?? true
  };
  const calls = [];
  const run = async (argv, opts = {}) => {
    calls.push({ argv: [...argv], opts: { ...opts } });
    const joined = argv.join(" ");
    if (joined.includes("policy-gate.sh")) {
      return { code: state.gateCode, stdout: "", stderr: "" };
    }
    if (joined.includes("attempt-bridge.sh")) {
      if (argv.includes("token")) {
        if (argv.includes("--revoke")) {
          return { code: 0, stdout: "proxy_token_revoked=yes\n", stderr: "" };
        }
        return {
          code: state.tokenCode,
          stdout: state.tokenCode === 0 ? `proxy_attempt=x\nproxy_token=${state.token}\n` : "",
          stderr: ""
        };
      }
      if (argv.includes("create")) {
        state.bridgeExists = true;
        return { code: options.createCode ?? 0, stdout: "", stderr: "" };
      }
      if (argv.includes("destroy")) {
        state.bridgeExists = false;
        return { code: options.destroyCode ?? 0, stdout: "", stderr: "" };
      }
      if (argv.includes("check")) {
        return { code: options.checkCode ?? 0, stdout: "", stderr: "" };
      }
    }
    if (joined.includes("register_token.py")) {
      if (argv.includes("--revoke")) {
        return { code: 0, stdout: "proxy_token_revoked=yes\n", stderr: "" };
      }
      return {
        code: state.tokenCode,
        stdout: `proxy_attempt=x\nproxy_token=${state.token}\n`,
        stderr: ""
      };
    }
    if (joined.includes("network create")) {
      state.bridgeExists = true;
      return { code: options.createCode ?? 0, stdout: "", stderr: "" };
    }
    if (joined.includes("network rm")) {
      state.bridgeExists = false;
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const inspectBridge = async () => ({
    exists: state.bridgeExists,
    internal: state.bridgeInternal,
    gateway: state.gateway
  });
  const probeTcp = async () => state.healthy;
  return { calls, state, deps: { run, inspectBridge, probeTcp } };
}

test("attempt ids are deterministic, short and safe", () => {
  const a = deriveAttemptId("run-123");
  const b = deriveAttemptId("run-123");
  assert.equal(a, b);
  assert.match(a, /^pc-eg-[a-f0-9]{8}$/);
  assert.ok(a.length <= 15);
  assert.notEqual(a, deriveAttemptId("run-124"));
  assert.throws(() => deriveAttemptId("../escape"), (error) => error.code === RESTRICTED_EGRESS_ERRORS.profile);
});

test("gate exit 78 maps to restricted_egress_policy_missing with no bridge or token", async () => {
  const { calls, deps } = makeDeps({ gateCode: 78 });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-gate", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.policyMissing
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].argv.join(" "), /--profile restricted_egress/);
  assert.doesNotMatch(calls[0].argv.join(" "), /offline-fixture/);
});

test("a non-zero gate maps to restricted_egress_policy_gate_error", async () => {
  const { deps } = makeDeps({ gateCode: 2 });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-gate", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.policyGate
  );
});

test("missing bridge and no helper aborts with restricted_egress_bridge_missing", async () => {
  const { deps } = makeDeps({ bridgeExists: false });
  const failing = {
    ...deps,
    run: async (argv, opts) => {
      if (argv.join(" ").includes("attempt-bridge.sh")) return { code: 1, stdout: "", stderr: "" };
      return deps.run(argv, opts);
    }
  };
  const controller = createRestrictedEgress(failing);
  await assert.rejects(
    controller.prepare({ runId: "run-bridge", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
});

test("a helper serialization refusal surfaces restricted_egress_egress_busy and does not roll back a bridge it did not create", async () => {
  for (const reason of ["another_attempt_bridge_exists", "gateway_address_in_use"]) {
    const { calls, deps } = makeDeps({ bridgeExists: false });
    const refusing = {
      ...deps,
      run: async (argv, opts) => {
        if (argv.join(" ").includes("attempt-bridge.sh create")) {
          return { code: 3, stdout: `bridge_helper_refusal=${reason}\n`, stderr: "" };
        }
        return deps.run(argv, opts);
      }
    };
    const controller = createRestrictedEgress(refusing);
    await assert.rejects(
      controller.prepare({ runId: "run-busy", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
      (error) => {
        assert.equal(error.code, RESTRICTED_EGRESS_ERRORS.egressBusy, reason);
        assert.equal(error.details.reason, reason);
        assert.match(error.message, /serialized/);
        assert.match(error.message, /10\.88\.0\.1/);
        assert.match(error.message, /10\.88\.0\.0\/29/);
        return true;
      }
    );
    assert.ok(
      !calls.some((call) => /attempt-bridge\.sh destroy/.test(call.argv.join(" "))),
      "a refused create must not attempt a rollback destroy"
    );
  }
});

test("an unrelated bridge create failure stays restricted_egress_bridge_missing", async () => {
  const { deps } = makeDeps({ bridgeExists: false });
  const failing = {
    ...deps,
    run: async (argv, opts) => {
      if (argv.join(" ").includes("attempt-bridge.sh create")) {
        return { code: 1, stdout: "bridge_helper=create_bridge_failed\n", stderr: "" };
      }
      return deps.run(argv, opts);
    }
  };
  const controller = createRestrictedEgress(failing);
  await assert.rejects(
    controller.prepare({ runId: "run-create-fail", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
});

test("a second concurrent restricted attempt fails with a clear serialization error", async () => {
  const created = new Set();
  const calls = [];
  const run = async (argv) => {
    calls.push([...argv]);
    const joined = argv.join(" ");
    if (joined.includes("policy-gate.sh")) return { code: 0, stdout: "", stderr: "" };
    if (joined.includes("attempt-bridge.sh")) {
      const bridge = argv[argv.indexOf("--bridge") + 1];
      if (argv.includes("create")) {
        if (created.size > 0) {
          return { code: 3, stdout: "bridge_helper_refusal=another_attempt_bridge_exists\n", stderr: "" };
        }
        created.add(bridge);
        return { code: 0, stdout: "bridge_create=pass\n", stderr: "" };
      }
      if (argv.includes("token")) {
        return { code: 0, stdout: "proxy_token=tok_race\n", stderr: "" };
      }
      if (argv.includes("destroy")) {
        created.delete(bridge);
        return { code: 0, stdout: "bridge_destroy=pass\n", stderr: "" };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const inspectBridge = async (name) => ({
    exists: created.has(name),
    internal: true,
    gateway: "10.88.0.1"
  });
  const probeTcp = async () => true;
  const egress = createRestrictedEgress({ run, inspectBridge, probeTcp });

  const first = await egress.prepare({
    runId: "run-first",
    restrictedEgress: restrictedEgress(),
    podmanBinary: "/usr/bin/podman"
  });
  assert.equal(created.size, 1);

  await assert.rejects(
    egress.prepare({ runId: "run-second", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => {
      assert.equal(error.code, RESTRICTED_EGRESS_ERRORS.egressBusy);
      assert.equal(error.details.reason, "another_attempt_bridge_exists");
      assert.match(error.message, /restricted-egress attempts are serialized/);
      assert.match(error.message, /10\.88\.0\.1/);
      return true;
    }
  );

  await egress.cleanup({
    attemptId: first.attemptId,
    restrictedEgress: restrictedEgress(),
    podmanBinary: "/usr/bin/podman",
    bridgeCreatedByAdapter: true
  });
  assert.equal(created.size, 0, "the first attempt's bridge is removed on teardown");
});

test("external bridge ownership refuses a missing bridge and creates nothing", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({
      runId: "run-external",
      restrictedEgress: restrictedEgress({ bridgeOwner: "external", bridgeHelperPath: undefined }),
      podmanBinary: "/usr/bin/podman"
    }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
  assert.ok(!calls.some((call) => /attempt-bridge\.sh create|network create/.test(call.argv.join(" "))));
});

test("a non-internal bridge is refused", async () => {
  const { deps } = makeDeps({ bridgeExists: true, bridgeInternal: false });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-bridge", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
});

test("a gateway mismatch is refused", async () => {
  const { deps } = makeDeps({ bridgeExists: true, gateway: "10.88.0.2" });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-bridge", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
});

test("unreachable proxy aborts and removes a bridge the adapter created", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false, healthy: false });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-proxy", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.proxyUnavailable
  );
  const joined = calls.map((call) => call.argv.join(" "));
  assert.ok(joined.some((line) => /attempt-bridge\.sh create/.test(line)));
  assert.ok(joined.some((line) => /attempt-bridge\.sh destroy/.test(line)));
  assert.ok(!joined.some((line) => /register_token\.py/.test(line)));
});

test("the real TCP probe retries until a freshly started proxy binds", async () => {
  let clock = 0;
  let attempts = 0;
  const probe = createTcpProbe({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    connectOnce: async () => {
      attempts += 1;
      return attempts >= 3;
    }
  });
  assert.equal(await probe.probeTcp("10.88.0.1", 3128, 2_000), true);
  assert.equal(attempts, 3);
});

test("the real TCP probe gives up when the proxy never binds", async () => {
  let clock = 0;
  let attempts = 0;
  const probe = createTcpProbe({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    connectOnce: async () => {
      attempts += 1;
      return false;
    }
  });
  assert.equal(await probe.probeTcp("10.88.0.1", 3128, 1_000), false);
  assert.ok(attempts >= 6, "the probe must make repeated bounded attempts");
});

test("token helper failure aborts and rolls back the bridge", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false, tokenCode: 2 });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({ runId: "run-token", restrictedEgress: restrictedEgress(), podmanBinary: "/usr/bin/podman" }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.proxyToken
  );
  const joined = calls.map((call) => call.argv.join(" "));
  assert.ok(joined.some((line) => /attempt-bridge\.sh destroy/.test(line)));
});

test("helper-owned token registration and revoke use the bridge helper token subcommand", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: true, token: "tok_helper" });
  const egress = createRestrictedEgress(deps);
  const prepared = await egress.prepare({
    runId: "run-token-helper",
    restrictedEgress: restrictedEgress(),
    podmanBinary: "/usr/bin/podman"
  });
  assert.equal(
    prepared.env.HTTP_PROXY,
    `http://${prepared.attemptId}:tok_helper@10.88.0.1:3128`
  );
  await egress.cleanup({
    attemptId: prepared.attemptId,
    restrictedEgress: restrictedEgress(),
    podmanBinary: "/usr/bin/podman",
    bridgeCreatedByAdapter: false
  });
  const tokenCalls = calls.filter(
    (call) =>
      call.argv.some((arg) => arg.includes("attempt-bridge.sh")) && call.argv.includes("token")
  );
  const register = tokenCalls.find((call) => call.argv.includes("--ttl"));
  assert.ok(register, "token registration must go through the helper");
  assert.deepEqual(register.argv.slice(register.argv.indexOf("token")), [
    "token",
    "--bridge",
    prepared.attemptId,
    "--subnet",
    "10.88.0.0/29",
    "--gateway",
    "10.88.0.1",
    "--ttl",
    "900"
  ]);
  assert.ok(tokenCalls.some((call) => call.argv.includes("--revoke")));
  assert.ok(!calls.some((call) => call.argv.join(" ").includes("register_token.py")));
});

test("adapter-owned bridges keep the direct token helper path", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: true });
  const egress = createRestrictedEgress(deps);
  await egress.prepare({
    runId: "run-token-direct",
    restrictedEgress: restrictedEgress({ bridgeOwner: "adapter", bridgeHelperPath: undefined }),
    podmanBinary: "/usr/bin/podman"
  });
  assert.ok(
    calls.some((call) => call.argv.join(" ").includes("register_token.py --attempt-id")),
    "direct path must still pass --attempt-id"
  );
});

test("success returns the container proxy env and never puts the token on argv", async () => {
  const { calls, state, deps } = makeDeps({ bridgeExists: true, token: "tok_secret_value" });
  const egress = createRestrictedEgress(deps);
  const prepared = await egress.prepare({
    runId: "run-ok",
    restrictedEgress: restrictedEgress({ elevation: ["sudo", "-n"] }),
    podmanBinary: "/usr/bin/podman"
  });
  assert.equal(prepared.attemptId, deriveAttemptId("run-ok"));
  assert.equal(prepared.bridgeCreatedByAdapter, false);
  assert.equal(
    prepared.env.HTTP_PROXY,
    `http://${prepared.attemptId}:tok_secret_value@10.88.0.1:3128`
  );
  assert.equal(prepared.env.HTTPS_PROXY, prepared.env.HTTP_PROXY);
  assert.equal(prepared.env.NO_PROXY, "127.0.0.1,localhost");
  assert.equal(prepared.env.NODE_USE_ENV_PROXY, "1");
  for (const call of calls) {
    assert.ok(!call.argv.includes("tok_secret_value"), "token must not appear on argv");
  }
  assert.equal(state.bridgeExists, true);
});

test("helper creation is invoked with the elevation prefix and exact names", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false });
  const egress = createRestrictedEgress(deps);
  await egress.prepare({
    runId: "run-helper",
    restrictedEgress: restrictedEgress({ elevation: ["sudo", "-n"] }),
    podmanBinary: "/usr/bin/podman"
  });
  const create = calls.find((call) => call.argv.join(" ").includes("attempt-bridge.sh create"));
  assert.ok(create);
  assert.deepEqual(create.argv.slice(0, 3), ["sudo", "-n", "/usr/local/lib/paperclip-egress/attempt-bridge.sh"]);
  assert.ok(create.argv.includes("--bridge"));
  assert.ok(create.argv.includes(deriveAttemptId("run-helper")));
  assert.ok(create.argv.includes("--subnet"));
  assert.ok(create.argv.includes("--gateway"));
});

test("netns attach returns host networking and verifies the namespace via the helper", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false });
  const egress = createRestrictedEgress(deps);
  const prepared = await egress.prepare({
    runId: "run-netns",
    restrictedEgress: restrictedEgress({ attachMode: "netns", elevation: ["sudo", "-n"] }),
    podmanBinary: "/usr/bin/podman"
  });
  assert.equal(prepared.networkName, "host");
  assert.equal(prepared.attachMode, "netns");
  assert.equal(prepared.netnsName, deriveAttemptId("run-netns"));
  const create = calls.find((call) => call.argv.includes("create"));
  assert.ok(create);
  assert.equal(create.argv[create.argv.indexOf("--mode") + 1], "netns");
  const joined = calls.map((call) => call.argv.join(" "));
  assert.ok(joined.some((line) => line.includes("attempt-bridge.sh check") && line.includes("--mode netns")));
});

test("a missing or misconfigured namespace fails closed with no token registered", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false, checkCode: 1 });
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.prepare({
      runId: "run-netns",
      restrictedEgress: restrictedEgress({ attachMode: "netns" }),
      podmanBinary: "/usr/bin/podman"
    }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.bridgeMissing
  );
  assert.ok(!calls.some((call) => call.argv.join(" ").includes("register_token.py")));
});

test("adapter-owned bridges use podman network create/rm", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: false });
  const egress = createRestrictedEgress(deps);
  const prepared = await egress.prepare({
    runId: "run-adapter",
    restrictedEgress: restrictedEgress({ bridgeOwner: "adapter", bridgeHelperPath: undefined }),
    podmanBinary: "/usr/bin/podman"
  });
  assert.equal(prepared.bridgeCreatedByAdapter, true);
  const create = calls.find((call) => call.argv.join(" ").includes("network create"));
  assert.ok(create);
  assert.ok(create.argv.includes("--internal"));
  assert.ok(create.argv.includes("--disable-dns"));
  await egress.cleanup({
    attemptId: prepared.attemptId,
    restrictedEgress: restrictedEgress({ bridgeOwner: "adapter", bridgeHelperPath: undefined }),
    podmanBinary: "/usr/bin/podman",
    bridgeCreatedByAdapter: true
  });
  assert.ok(calls.some((call) => call.argv.join(" ").includes("network rm --force")));
});

test("cleanup revokes the token and removes only a bridge it created", async () => {
  const { calls, deps } = makeDeps({ bridgeExists: true });
  const egress = createRestrictedEgress(deps);
  const attemptId = deriveAttemptId("run-clean");
  await egress.cleanup({
    attemptId,
    restrictedEgress: restrictedEgress(),
    podmanBinary: "/usr/bin/podman",
    bridgeCreatedByAdapter: false
  });
  const joined = calls.map((call) => call.argv.join(" "));
  assert.ok(joined.some((line) => line.includes("--revoke")));
  assert.ok(!joined.some((line) => line.includes("attempt-bridge.sh destroy")));
});

test("cleanup rejects an unsafe attempt id", async () => {
  const { deps } = makeDeps();
  const egress = createRestrictedEgress(deps);
  await assert.rejects(
    egress.cleanup({
      attemptId: "pc-eg-../../etc",
      restrictedEgress: restrictedEgress(),
      podmanBinary: "/usr/bin/podman",
      bridgeCreatedByAdapter: false
    }),
    (error) => error.code === RESTRICTED_EGRESS_ERRORS.profile
  );
});

// Regression: the production factory passed a { run } runner object where the
// inspector called it as a function, so every restricted probe died in
// verifyBridge with "the attempt bridge could not be inspected".
test("the real bridge inspector accepts the runner object and invokes ip through it", async () => {
  const calls: string[][] = [];
  const runner = {
    run: async (argv: string[]) => {
      calls.push(argv);
      if (argv.includes("addr")) {
        return { code: 0, stdout: "inet 10.88.0.1/29 brd 10.88.0.7 scope global pc-eg-abcdef12\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
  };
  const inspector = createRealBridgeInspector(runner, { exists: () => true });
  const bridge = await inspector.inspectBridge("pc-eg-abcdef12");
  assert.equal(bridge.exists, true);
  assert.equal(bridge.internal, true);
  assert.equal(bridge.gateway, "10.88.0.1");
  assert.ok(calls.length >= 3, "ip addr and both default-route checks must run");
  assert.throws(
    () => createRealBridgeInspector({} as never),
    (error: Error) => error instanceof TypeError
  );
});
