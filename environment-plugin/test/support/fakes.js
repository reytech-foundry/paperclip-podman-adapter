import { readFileSync } from "node:fs";

/**
 * Recording fake for the Podman runner. It never spawns a process and never
 * touches the host. Responses are keyed by the Podman verb so a test can inject
 * a specific failure without changing the provider.
 */

export class FakePodman {
  constructor(options = {}) {
    this.calls = [];
    this.containers = new Map();
    this.labels = new Map();
    this.options = options;
    this.failures = new Map();
  }

  failOn(verb, result) {
    this.failures.set(verb, result);
    return this;
  }

  runner() {
    return {
      run: async (argv, runOptions = {}) => {
        const call = { argv: [...argv], options: { ...runOptions } };
        this.calls.push(call);
        const verb = podmanVerb(argv);
        const injected = this.failures.get(verb);
        if (injected) {
          return normalizeResult(injected);
        }
        switch (verb) {
          case "version":
            return ok(this.options.version ?? "podman version 5.4.1\n");
          case "info":
            return ok(JSON.stringify({ host: { security: { rootless: this.options.rootless ?? true } } }));
          case "image-inspect":
            return this.options.imageStaged === false
              ? { code: 125, stdout: "", stderr: "image not known", timedOut: false }
              : ok(`${this.options.imageDigest ?? "sha256:1c050e2b4b0ece4e5e5c403795ab7589221512fead14ca629527ddc7fcd392fc"}\n`);
          case "create": {
            const name = flagValue(argv, "--name");
            const envFile = flagValue(argv, "--env-file");
            if (envFile) {
              try {
                call.envFile = readFileSync(envFile, "utf8");
              } catch {
                call.envFile = null;
              }
            }
            this.containers.set(name, "created");
            this.labels.set(name, parseLabels(argv));
            return ok("");
          }
          case "start": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            this.containers.set(name, "running");
            return ok("");
          }
          case "stop": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            this.containers.set(name, "exited");
            return ok("");
          }
          case "kill": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            this.containers.set(name, "exited");
            return ok("");
          }
          case "rm": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            this.containers.delete(name);
            this.labels.delete(name);
            return ok("");
          }
          case "inspect": {
            const name = argv[argv.length - 1];
            const status = this.containers.get(name);
            if (!status) return notFound();
            return ok(`${status}\n`);
          }
          case "label-inspect": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            return ok(`${this.labels.get(name)?.["io.paperclip.podman.managed"] ?? ""}\n`);
          }
          case "attempt-inspect": {
            const name = argv[argv.length - 1];
            if (!this.containers.has(name)) return notFound();
            return ok(`${this.labels.get(name)?.["io.paperclip.podman.attempt"] ?? ""}\n`);
          }
          case "ps": {
            const filters = [];
            for (let i = 0; i < argv.length; i += 1) {
              if (argv[i] === "--filter") filters.push(argv[i + 1] ?? "");
            }
            const runFilter = filters.find((value) => value.startsWith("label=io.paperclip.podman.run="));
            const wantRun = runFilter?.slice("label=io.paperclip.podman.run=".length);
            const requireManaged = filters.includes("label=io.paperclip.podman.managed=true");
            const names = [];
            for (const [name] of this.containers) {
              const labels = this.labels.get(name) ?? {};
              if (requireManaged && labels["io.paperclip.podman.managed"] !== "true") continue;
              if (wantRun !== undefined && labels["io.paperclip.podman.run"] !== wantRun) continue;
              names.push(name);
            }
            return ok(names.length > 0 ? `${names.join("\n")}\n` : "");
          }
          case "exec": {
            const name = execContainer(argv);
            if (!this.containers.has(name)) return notFound();
            const envFile = flagValue(argv, "--env-file");
            if (envFile) {
              try {
                call.envFile = readFileSync(envFile, "utf8");
              } catch {
                call.envFile = null;
              }
            }
            if (this.options.execResult) return normalizeResult(this.options.execResult);
            return ok("");
          }
          default:
            return ok("");
        }
      }
    };
  }

  verbs() {
    return this.calls.map((call) => podmanVerb(call.argv));
  }
}

function podmanVerb(argv) {
  const rest = unwrapPodmanArgs(argv);
  if (rest[0] === "--version") return "version";
  if (rest[0] === "container") {
    if (rest[1] === "inspect" && argv.some((value) => value.includes("io.paperclip.podman.attempt"))) {
      return "attempt-inspect";
    }
    if (rest[1] === "inspect" && argv.some((value) => value.includes("Config.Labels"))) {
      return "label-inspect";
    }
    return rest[1] ?? "container";
  }
  if (rest[0] === "image") return "image-inspect";
  return rest[0] ?? "unknown";
}

/**
 * The netns attach path prefixes the real Podman argv with
 * `... elevation bridgeHelper podman --netns <name> --`. Tests must see the
 * verb and container name from the Podman arguments, not the helper prefix.
 */
function unwrapPodmanArgs(argv) {
  const nsIndex = argv.indexOf("--netns");
  if (nsIndex >= 0 && argv.includes("podman")) {
    const sep = argv.indexOf("--", nsIndex + 2);
    if (sep >= 0) return argv.slice(sep + 1);
  }
  return argv.slice(1);
}

function flagValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function parseLabels(argv) {
  const labels = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--label") continue;
    const pair = argv[i + 1] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return labels;
}

function execContainer(argv) {
  const rest = unwrapPodmanArgs(argv);
  const start = rest.findIndex((value) => value === "exec");
  for (let i = start + 1; i < rest.length; i += 1) {
    const value = rest[i];
    if (value === "--workdir" || value === "--env" || value === "--env-file") {
      i += 1;
      continue;
    }
    if (value.startsWith("-")) continue;
    return value;
  }
  return undefined;
}

function ok(stdout) {
  return { code: 0, signal: null, stdout, stderr: "", timedOut: false };
}

function notFound() {
  return { code: 125, signal: null, stdout: "", stderr: "Error: no such container", timedOut: false, notFound: true };
}

function normalizeResult(value) {
  return {
    code: value.code ?? 0,
    signal: value.signal ?? null,
    stdout: value.stdout ?? "",
    stderr: value.stderr ?? "",
    timedOut: value.timedOut ?? false,
    notFound: value.notFound ?? false
  };
}

export function createFakeHostFacts(overrides = {}) {
  return {
    runtimeDirReadableWritable: () => true,
    cgroupDelegated: () => true,
    binaryExecutable: () => true,
    subidRanges: () => ({ subuid: true, subgid: true }),
    currentUser: () => "paperclip",
    ...overrides
  };
}

export const PINNED_IMAGE =
  "ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:1c050e2b4b0ece4e5e5c403795ab7589221512fead14ca629527ddc7fcd392fc";

export const VALID_CONFIG = Object.freeze({
  image: PINNED_IMAGE,
  runtimeDir: "/run/paperclip",
  cgroupRoot: "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/paperclip.service",
  podmanBinary: "/usr/bin/podman",
  rootless: true,
  networkMode: "none",
  remoteCwd: "/workspace",
  workspaceSizeMb: 4096
});

export const VALID_RESTRICTED_EGRESS = Object.freeze({
  policyGatePath: "/usr/local/lib/paperclip-egress/policy-gate.sh",
  varsPath: "/etc/paperclip-egress/vars.env",
  proxyUser: "paperclip-egress",
  proxyPort: 3128,
  bridgeSubnet: "10.88.0.0/29",
  bridgeGateway: "10.88.0.1",
  bridgeOwner: "helper",
  bridgeHelperPath: "/usr/local/lib/paperclip-egress/attempt-bridge.sh",
  attachMode: "bridge_name",
  netnsDir: "/run/netns",
  tokenPython: "/usr/bin/python3",
  tokenHelperPath: "/usr/local/lib/paperclip-egress/register_token.py",
  tokenTtlSeconds: 900,
  noProxy: "127.0.0.1,localhost",
  elevation: []
});

export const RESTRICTED_CONFIG = Object.freeze({
  ...VALID_CONFIG,
  networkMode: "restricted_egress",
  restrictedEgress: VALID_RESTRICTED_EGRESS
});

export const RESTRICTED_NETNS_CONFIG = Object.freeze({
  ...VALID_CONFIG,
  networkMode: "restricted_egress",
  restrictedEgress: { ...VALID_RESTRICTED_EGRESS, attachMode: "netns" }
});

/**
 * A representative lease metadata record as the host rebuilds it for teardown.
 *
 * On destroy/release/stop the host calls `sandboxConfigFromLeaseMetadataLoose`
 * and then `stripSandboxProviderEnvelope`, which drops `provider` and
 * `streamRunLogs` but leaves the rest of the lease metadata. The object below
 * mirrors a live `pending_cleanup` lease: provider options, host-owned options,
 * and every host bookkeeping field the provider must accept and drop.
 */
export const FULL_LEASE_METADATA = Object.freeze({
  image: PINNED_IMAGE,
  driver: "sandbox",
  agentId: "9a7bc33d-952c-4175-bd8a-86f8142ce90d",
  pluginId: "9fb195fa-8635-4db5-83d0-1d5723eb5f88",
  rootless: true,
  pluginKey: "paperclip.podman-environment",
  remoteCwd: "/workspace",
  cgroupRoot: "/sys/fs/cgroup/system.slice/paperclip.service",
  reuseLease: false,
  runtimeDir: "/run/paperclip",
  networkMode: "none",
  sandboxName: "pc-3828af0e-0a6a-49ba-9cf2-6058b6a84063",
  podmanBinary: "/usr/bin/podman",
  leaseController: {
    pid: 3025,
    bootId: "2591e56c-4605-451c-959f-65b847a1e6d0",
    hostHash: "9aa6f5ad7099a2363e39e52e42aa63ef",
    processStartedAt: "2026-12-03T17:14:34.100Z"
  },
  workspaceSizeMb: 4096,
  creationOperationId: "40983358-3e5f-4868-8c48-c6b21a87b348",
  sandboxProviderPlugin: true,
  executionWorkspaceMode: "shared_workspace",
  attemptId: "pc-eg-deadbeef",
  pendingCleanupInFlight: false,
  pendingCleanupAttemptId: "46dfe9a3-dbf1-4894-8ad6-44f0f8440bf9",
  sandboxLeaseAcquisition: { outcome: "created" },
  pendingCleanupController: {
    pid: 2468,
    bootId: "9bbcb1ef-9564-4a07-add1-3e8dc629678f",
    hostHash: "19aea8bb528aea2c0f04c48deaab0091",
    attemptId: "46dfe9a3-dbf1-4894-8ad6-44f0f8440bf9",
    countedAttempt: true,
    processStartedAt: "2026-12-04T07:45:23.240Z"
  },
  pendingCleanupRetryAfterMs: 1796394465373,
  pendingCleanupRetryAttempts: 6,
  pendingCleanupRetryCapWarned: true,
  pendingCleanupManualAttemptId: "2ad3621e-a625-4644-9167-3cd998f9a1d8",
  pendingCleanupLeaseExpiresAtMs: 1796393565340
});

/**
 * A representative `workspaceRealization` record as the host writes it into
 * lease metadata during remote-workspace preparation. The provider must accept
 * it and never copy it into the normalized profile.
 */
export const WORKSPACE_REALIZATION = Object.freeze({
  version: 1,
  mode: "in_place",
  authoritativeRoot: "/workspace",
  pathAliases: [],
  outboundRestorePaths: [],
  provider: "sandbox",
  environmentId: "c1d2e3f4-5678-4a9b-8c7d-6e5f4a3b2c1d",
  leaseId: "b8d40d5d-cc17-4621-ab38-f0116d5c447a",
  providerLeaseId: "pc-3828af0e-0a6a-49ba-9cf2-6058b6a84063",
  additional: []
});

/** A representative reusable-lease scope the host stamps into lease metadata. */
export const REUSABLE_SANDBOX_LEASE = Object.freeze({
  adapterType: "paperclip_runner",
  environmentId: "c1d2e3f4-5678-4a9b-8c7d-6e5f4a3b2c1d",
  provider: "sandbox",
  providerLeaseId: "pc-3828af0e-0a6a-49ba-9cf2-6058b6a84063"
});

/** Host bookkeeping keys the provider must accept and drop. */
export const HOST_BOOKKEEPING_KEYS = Object.freeze([
  "driver",
  "pluginId",
  "pluginKey",
  "leaseController",
  "creationOperationId",
  "sandboxProviderPlugin",
  "executionWorkspaceMode",
  "attemptId",
  "pendingCleanupInFlight",
  "pendingCleanupAttemptId",
  "pendingCleanupManualAttemptId",
  "sandboxLeaseAcquisition",
  "workspaceRealization",
  "reusableSandboxLease",
  "pendingCleanupController",
  "pendingCleanupRetryAfterMs",
  "pendingCleanupRetryAttempts",
  "pendingCleanupRetryCapWarned",
  "pendingCleanupLeaseExpiresAtMs"
]);
