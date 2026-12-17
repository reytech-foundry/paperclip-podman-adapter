import test from "node:test";
import assert from "node:assert/strict";
import { validateConfig, PINNED_RUNTIME_IMAGE } from "../src/config.js";
import { createFakeHostFacts, FULL_LEASE_METADATA, HOST_BOOKKEEPING_KEYS, REUSABLE_SANDBOX_LEASE, VALID_CONFIG, VALID_RESTRICTED_EGRESS, WORKSPACE_REALIZATION } from "./support/fakes.js";

const facts = () => createFakeHostFacts();

test("accepts the pinned image and the restricted profile", () => {
  const result = validateConfig(VALID_CONFIG, { hostFacts: facts() });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
  assert.equal(result.normalizedConfig.networkMode, "none");
  assert.equal(result.normalizedConfig.rootless, true);
});

test("refuses a missing image", () => {
  const result = validateConfig({ ...VALID_CONFIG, image: undefined }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /image is required/);
});

test("refuses an unpinned image tag", () => {
  const result = validateConfig({ ...VALID_CONFIG, image: "ghcr.io/example/runtime:latest" }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /pinned with @sha256/);
});

test("refuses a different digest", () => {
  const wrong = `ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:${"0".repeat(64)}`;
  const result = validateConfig({ ...VALID_CONFIG, image: wrong }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not the approved runtime image/);
});

test("refuses rootful Podman", () => {
  const result = validateConfig({ ...VALID_CONFIG, rootless: false }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /rootful Podman is refused/);
});

test("refuses a missing delegated cgroup root", () => {
  const result = validateConfig({ ...VALID_CONFIG, cgroupRoot: undefined }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /cgroupRoot is required/);
});

test("refuses the host cgroup root", () => {
  const result = validateConfig({ ...VALID_CONFIG, cgroupRoot: "/sys/fs/cgroup" }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /delegated subtree/);
});

test("refuses when host facts report the cgroup subtree is not delegated", () => {
  const result = validateConfig(VALID_CONFIG, {
    hostFacts: createFakeHostFacts({ cgroupDelegated: () => false })
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not a delegated cgroup subtree/);
});

test("refuses an unreadable runtime directory", () => {
  const result = validateConfig(VALID_CONFIG, {
    hostFacts: createFakeHostFacts({ runtimeDirReadableWritable: () => false })
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not readable and writable/);
});

test("refuses missing subuid/subgid ranges", () => {
  const result = validateConfig(VALID_CONFIG, {
    hostFacts: createFakeHostFacts({ subidRanges: () => ({ subuid: false, subgid: false }) })
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /missing \/etc\/subuid/);
  assert.match(result.errors.join(" "), /missing \/etc\/subgid/);
});

test("refuses host-path mounts", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, hostMounts: ["/home/paperclip:/host"] },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /hostMounts is not permitted/);
});

test("refuses privileged containers", () => {
  const result = validateConfig({ ...VALID_CONFIG, privileged: true }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /privileged is not permitted/);
});

test("refuses an unknown network profile", () => {
  const result = validateConfig({ ...VALID_CONFIG, networkMode: "host" }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /only "none" and "restricted_egress" are accepted/);
});

test("restricted_egress requires a restrictedEgress block", () => {
  const result = validateConfig({ ...VALID_CONFIG, networkMode: "restricted_egress" }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /config\.restrictedEgress is required/);
});

test("accepts a complete restricted_egress restrictedEgress block", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: VALID_RESTRICTED_EGRESS },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.normalizedConfig.networkMode, "restricted_egress");
  assert.equal(result.normalizedConfig.restrictedEgress.bridgeGateway, "10.88.0.1");
  assert.equal(result.normalizedConfig.restrictedEgress.tokenTtlSeconds, 900);
  assert.deepEqual(result.normalizedConfig.restrictedEgress.elevation, []);
});

test("accepts the netns attach mode with helper ownership", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: { ...VALID_RESTRICTED_EGRESS, attachMode: "netns" } },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.normalizedConfig.restrictedEgress.attachMode, "netns");
  assert.equal(result.normalizedConfig.restrictedEgress.netnsDir, "/run/netns");
});

test("refuses netns attach without the root helper", () => {
  const result = validateConfig(
    {
      ...VALID_CONFIG,
      networkMode: "restricted_egress",
      restrictedEgress: { ...VALID_RESTRICTED_EGRESS, attachMode: "netns", bridgeOwner: "adapter", bridgeHelperPath: undefined }
    },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /attachMode "netns" requires bridgeOwner "helper"/);
});

test("refuses an unknown attach mode", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: { ...VALID_RESTRICTED_EGRESS, attachMode: "host" } },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /attachMode must be "bridge_name" or "netns"/);
});

test("refuses a gateway outside the bridge subnet", () => {
  const result = validateConfig(
    {
      ...VALID_CONFIG,
      networkMode: "restricted_egress",
      restrictedEgress: { ...VALID_RESTRICTED_EGRESS, bridgeGateway: "10.99.0.1" }
    },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /inside bridgeSubnet/);
});

test("refuses a non-/29-ish or malformed subnet", () => {
  for (const bridgeSubnet of ["10.88.0.1", "10.88.0.0/8", "10.88.0.0/30"]) {
    const result = validateConfig(
      { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: { ...VALID_RESTRICTED_EGRESS, bridgeSubnet } },
      { hostFacts: facts() }
    );
    assert.equal(result.ok, false, bridgeSubnet);
    assert.match(result.errors.join(" "), /between \/16 and \/29/);
  }
});

test("refuses helper ownership without a helper path", () => {
  const { bridgeHelperPath, ...rest } = VALID_RESTRICTED_EGRESS;
  const result = validateConfig(
    { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: { ...rest, bridgeOwner: "helper" } },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /bridgeHelperPath is required/);
});

test("refuses shell-like or relative restrictedEgress paths and elevation tokens", () => {
  const result = validateConfig(
    {
      ...VALID_CONFIG,
      networkMode: "restricted_egress",
      restrictedEgress: { ...VALID_RESTRICTED_EGRESS, policyGatePath: "relative/gate.sh", elevation: ["sudo;rm"] }
    },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /policyGatePath must be an absolute path/);
  assert.match(result.errors.join(" "), /elevation entries must be safe tokens/);
});

test("refuses an out-of-range token TTL", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, networkMode: "restricted_egress", restrictedEgress: { ...VALID_RESTRICTED_EGRESS, tokenTtlSeconds: 5 } },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /tokenTtlSeconds must be an integer 30\.\.86400/);
});

test("refuses unknown provider options", () => {
  const result = validateConfig({ ...VALID_CONFIG, extraFlag: "yes" }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /not a recognized provider option/);
});

test("accepts and drops the host-owned agentId envelope field", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, agentId: "dfbd23cd-7df7-4a3c-b089-d61e3279139e" },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(Object.hasOwn(result.normalizedConfig, "agentId"), false);
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
});

test("accepts and drops the host-injected agentId and sandboxName envelope fields", () => {
  const result = validateConfig(
    {
      ...VALID_CONFIG,
      agentId: "dfbd23cd-7df7-4a3c-b089-d61e3279139e",
      sandboxName: "pc-podman-test"
    },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(Object.hasOwn(result.normalizedConfig, "agentId"), false);
  assert.equal(Object.hasOwn(result.normalizedConfig, "sandboxName"), false);
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
});

test("still fails closed on an unknown option alongside sandboxName", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, sandboxName: "pc-podman-test", bogusOption: "yes" },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /config\.bogusOption is not a recognized provider option/);
  assert.doesNotMatch(result.errors.join(" "), /sandboxName/);
});

test("still fails closed on an unknown option alongside agentId", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, agentId: "dfbd23cd-7df7-4a3c-b089-d61e3279139e", extraFlag: "yes" },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /config\.extraFlag is not a recognized provider option/);
  assert.doesNotMatch(result.errors.join(" "), /agentId/);
});

test("still fails closed on a forbidden option alongside agentId", () => {
  const result = validateConfig(
    { ...VALID_CONFIG, agentId: "dfbd23cd-7df7-4a3c-b089-d61e3279139e", privileged: true },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /privileged is not permitted/);
});

test("accepts and drops the full host lease record rebuilt for teardown", () => {
  const result = validateConfig(FULL_LEASE_METADATA, { hostFacts: facts() });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
  for (const key of [...HOST_BOOKKEEPING_KEYS, "agentId", "sandboxName"]) {
    assert.equal(Object.hasOwn(result.normalizedConfig, key), false, `${key} leaked into normalizedConfig`);
  }
});

test("accepts and drops the host workspaceRealization record on the realize path", () => {
  const result = validateConfig(
    {
      ...FULL_LEASE_METADATA,
      workspaceRealization: WORKSPACE_REALIZATION,
      reusableSandboxLease: REUSABLE_SANDBOX_LEASE
    },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.normalizedConfig.image, PINNED_RUNTIME_IMAGE);
  for (const key of ["workspaceRealization", "reusableSandboxLease"]) {
    assert.equal(Object.hasOwn(result.normalizedConfig, key), false, `${key} leaked into normalizedConfig`);
  }
  assert.doesNotMatch(result.errors.join(" "), /not a recognized provider option/);
});

test("accepts the exact bookkeeping key set seen in the live lease record", () => {
  const observed = [
    ...HOST_BOOKKEEPING_KEYS,
    "agentId",
    "sandboxName"
  ];
  const result = validateConfig(
    { ...VALID_CONFIG, ...Object.fromEntries(observed.map((key) => [key, "host-value"])) },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.doesNotMatch(result.errors.join(" "), /not a recognized provider option/);
});

test("accepts the adapter's own attemptId lease-metadata key on the release path", () => {
  const result = validateConfig(
    { ...FULL_LEASE_METADATA, attemptId: "pc-eg-d0ecd205" },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(Object.hasOwn(result.normalizedConfig, "attemptId"), false);
  assert.doesNotMatch(result.errors.join(" "), /attemptId is not a recognized provider option/);
});

test("still fails closed on a genuinely unknown key in the full lease record", () => {
  const result = validateConfig(
    { ...FULL_LEASE_METADATA, rogueHostField: "unexpected" },
    { hostFacts: facts() }
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /config\.rogueHostField is not a recognized provider option/);
  for (const key of HOST_BOOKKEEPING_KEYS) {
    assert.doesNotMatch(result.errors.join(" "), new RegExp(`config\\.${key} `), `${key} was wrongly rejected`);
  }
});

test("workspaceSizeMb refuses a non-integer", () => {
  const result = validateConfig({ ...VALID_CONFIG, workspaceSizeMb: 4096.5 }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /integer between 64 and 65536/);
});

test("workspaceSizeMb refuses below the declared minimum", () => {
  const result = validateConfig({ ...VALID_CONFIG, workspaceSizeMb: 63 }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /integer between 64 and 65536/);
});

test("workspaceSizeMb refuses above the documented maximum", () => {
  const result = validateConfig({ ...VALID_CONFIG, workspaceSizeMb: 65537 }, { hostFacts: facts() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /integer between 64 and 65536/);
});

test("workspaceSizeMb accepts the bounds", () => {
  for (const value of [64, 65536]) {
    const result = validateConfig({ ...VALID_CONFIG, workspaceSizeMb: value }, { hostFacts: facts() });
    assert.equal(result.ok, true, result.errors.join("; "));
    assert.equal(result.normalizedConfig.workspaceSizeMb, value);
  }
});
