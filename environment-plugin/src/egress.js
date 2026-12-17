/**
 * restricted egress `restricted_egress` adapter path.
 *
 * Implements the ordered, fail-closed contract in
 * `host-readiness/restrictedEgress/adapter/INTEGRATION.md`:
 *
 *   1. policy gate (never `--offline-fixture`)
 *   2. per-attempt host-netns bridge exists, is internal, gateway matches
 *   3. proxy TCP health on the bridge gateway
 *   4. short-lived per-attempt proxy token, injected into the container env only
 *   5. create with `--network pc-eg-<attempt> --dns 0.0.0.0 -e <proxy vars>`
 *   6. revoke the token and remove exactly this attempt's bridge on exit
 *
 * The proxy binds one reviewed fixed gateway. Bridges are per attempt and are
 * created by a reviewed root-owned bridge helper (the adapter cannot create a
 * host-netns bridge as the unprivileged service user). The adapter verifies the
 * bridge before use; the host helper is a configured, narrowly scoped command,
 * never workload input. Attempts on the fixed sandbox subnet are serialized and
 * each bridge carries exactly one workload. A second concurrent attempt is
 * refused as `restricted_egress_egress_busy`, naming the reviewed gateway, instead of the
 * generic `restricted_egress_bridge_missing`; this is the documented single-concurrent
 * restricted-egress limit ().
 *
 * Every dependency (command runner, bridge inspector, TCP probe) is injectable
 * so the whole path is testable with no host contact.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";

export const RESTRICTED_EGRESS_ERRORS = Object.freeze({
  profile: "restricted_egress_profile_invalid",
  policyMissing: "restricted_egress_policy_missing",
  policyGate: "restricted_egress_policy_gate_error",
  bridgeMissing: "restricted_egress_bridge_missing",
  egressBusy: "restricted_egress_egress_busy",
  proxyUnavailable: "restricted_egress_proxy_unavailable",
  proxyToken: "restricted_egress_proxy_token_error"
});

const ATTEMPT_RE = /^pc-eg-[a-f0-9]{8}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Bridge creation is serialized on the one reviewed sandbox subnet/gateway, so
 * a concurrent attempt is a *busy* refusal, not a broken bridge. The reviewed
 * helper reports these with exit 3 and `bridge_helper_refusal=<reason>`; the
 * generic `bridge_missing` code is kept for every other create failure.
 */
const SERIALIZATION_REFUSALS = new Set([
  "another_attempt_bridge_exists",
  "gateway_address_in_use",
  "bridge_name_already_exists"
]);

function serializationReason(result) {
  const refusal = /^bridge_helper_refusal=([a-z0-9_]+)$/m.exec(String(result?.stdout ?? ""));
  if (refusal !== null && SERIALIZATION_REFUSALS.has(refusal[1])) return refusal[1];
  // The adapter-owned `podman network create` path reports the same subnet
  // conflict on stderr instead of the helper's typed refusal.
  if (/already (?:used|in use)|File exists|subnet .*already/i.test(String(result?.stderr ?? ""))) {
    return "subnet_in_use";
  }
  return undefined;
}

export function restrictedEgressError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.details = { ...details };
  return error;
}

/**
 * Derive the per-attempt bridge/token identity. The run id is arbitrary, but a
 * Linux bridge name is capped at 15 bytes, so a deterministic 8-hex digest is
 * used: `pc-eg-<8 hex>` = 14 bytes and cannot collide with a path or shell token.
 */
export function deriveAttemptId(runId) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
    throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.profile, "run id is not a safe attempt token");
  }
  const digest = createHash("sha256").update(runId).digest("hex").slice(0, 8);
  const attemptId = `pc-eg-${digest}`;
  if (!ATTEMPT_RE.test(attemptId)) {
    throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.profile, "derived attempt id is invalid");
  }
  return attemptId;
}

/**
 * Build the token-helper argv. In the supported `helper` bridge mode the token
 * store is touched through the reviewed bridge helper, whose sudoers grant
 * already permits arguments (the direct `python3 register_token.py` grant is
 * exact-argument and would reject `--attempt-id`). The helper pins the token
 * file, so workload input can never redirect where the token is written.
 */
function tokenArgv(restrictedEgress, attemptId, tail) {
  if (restrictedEgress.bridgeOwner === "helper") {
    return [
      ...restrictedEgress.elevation,
      restrictedEgress.bridgeHelperPath,
      "token",
      "--bridge",
      attemptId,
      "--subnet",
      restrictedEgress.bridgeSubnet,
      "--gateway",
      restrictedEgress.bridgeGateway,
      ...tail
    ];
  }
  return [
    ...restrictedEgress.elevation,
    restrictedEgress.tokenPython,
    restrictedEgress.tokenHelperPath,
    "--attempt-id",
    attemptId,
    ...tail
  ];
}

function tokenFrom(stdout) {
  for (const line of String(stdout).split("\n")) {
    const match = /^proxy_token=(.+)$/.exec(line.trim());
    if (match === null) continue;
    const token = match[1];
    if (token.length === 0 || /[\s\0]/.test(token)) return undefined;
    return token;
  }
  return undefined;
}

/**
 * Build the restricted-egress controller.
 *
 * @param {{
 *   run: (argv: string[], options?: { timeoutMs?: number, env?: Record<string,string> }) => Promise<{ code: number|null, stdout: string, stderr: string, timedOut?: boolean, notFound?: boolean }>,
 *   inspectBridge: (name: string) => Promise<{ exists: boolean, internal?: boolean, gateway?: string }>,
 *   probeTcp: (host: string, port: number, timeoutMs: number) => Promise<boolean>
 * }} deps
 */
export function createRestrictedEgress(deps) {
  if (
    deps === null ||
    typeof deps !== "object" ||
    typeof deps.run !== "function" ||
    typeof deps.inspectBridge !== "function" ||
    typeof deps.probeTcp !== "function"
  ) {
    throw new TypeError("restricted egress requires run, inspectBridge and probeTcp dependencies");
  }

  async function runGate(restrictedEgress) {
    const argv = [
      ...restrictedEgress.elevation,
      restrictedEgress.policyGatePath,
      "--profile",
      "restricted_egress",
      "--vars",
      restrictedEgress.varsPath,
      "--proxy-user",
      restrictedEgress.proxyUser
    ];
    let result;
    try {
      result = await deps.run(argv, { timeoutMs: 30_000 });
    } catch {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.policyGate, "the policy gate could not be executed");
    }
    if (result.code === 78) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.policyMissing, "the restricted egress policy is missing or unreadable");
    }
    if (result.code !== 0) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.policyGate, "the policy gate did not pass", {
        exitCode: result.code ?? -1
      });
    }
  }

  async function createBridge(restrictedEgress, attemptId, podmanBinary) {
    if (restrictedEgress.bridgeOwner === "external") {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge does not exist and external ownership forbids creation");
    }
    let argv;
    if (restrictedEgress.bridgeOwner === "helper") {
      argv = [
        ...restrictedEgress.elevation,
        restrictedEgress.bridgeHelperPath,
        "create",
        "--bridge",
        attemptId,
        "--subnet",
        restrictedEgress.bridgeSubnet,
        "--gateway",
        restrictedEgress.bridgeGateway,
        "--mode",
        restrictedEgress.attachMode ?? "bridge_name"
      ];
    } else {
      argv = [
        podmanBinary,
        "network",
        "create",
        "--internal",
        "--disable-dns",
        "--subnet",
        restrictedEgress.bridgeSubnet,
        "--gateway",
        restrictedEgress.bridgeGateway,
        attemptId
      ];
    }
    let result;
    try {
      result = await deps.run(argv, { timeoutMs: 60_000 });
    } catch {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge could not be created");
    }
    if (result.code !== 0) {
      const reason = serializationReason(result);
      if (reason !== undefined) {
        throw restrictedEgressError(
          RESTRICTED_EGRESS_ERRORS.egressBusy,
          `restricted-egress attempts are serialized on this host: another attempt holds the reviewed sandbox gateway ${restrictedEgress.bridgeGateway} (${restrictedEgress.bridgeSubnet}); retry after it is released`,
          { reason, exitCode: result.code ?? -1 }
        );
      }
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge could not be created", {
        exitCode: result.code ?? -1
      });
    }
  }

  async function verifyBridge(restrictedEgress, attemptId) {
    let bridge;
    try {
      bridge = await deps.inspectBridge(attemptId);
    } catch {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge could not be inspected");
    }
    if (bridge === null || bridge.exists !== true) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge does not exist");
    }
    if (bridge.internal !== true) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge is not internal (it has a default route)");
    }
    if (bridge.gateway !== restrictedEgress.bridgeGateway) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge gateway does not match the reviewed gateway");
    }
  }

  async function verifyNetns(restrictedEgress, attemptId) {
    if ((restrictedEgress.attachMode ?? "bridge_name") !== "netns") return;
    // The helper's read-only `check` proves the disposable namespace, its veth
    // peer and the workload address exist and that it has no default route.
    const argv = [
      ...restrictedEgress.elevation,
      restrictedEgress.bridgeHelperPath,
      "check",
      "--bridge",
      attemptId,
      "--subnet",
      restrictedEgress.bridgeSubnet,
      "--gateway",
      restrictedEgress.bridgeGateway,
      "--mode",
      "netns"
    ];
    let result;
    try {
      result = await deps.run(argv, { timeoutMs: 30_000 });
    } catch {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt namespace could not be inspected");
    }
    if (result.code !== 0) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt namespace does not exist or is misconfigured", {
        exitCode: result.code ?? -1
      });
    }
  }

  async function registerToken(restrictedEgress, attemptId) {
    const argv = tokenArgv(restrictedEgress, attemptId, ["--ttl", String(restrictedEgress.tokenTtlSeconds)]);
    let result;
    try {
      result = await deps.run(argv, { timeoutMs: 30_000 });
    } catch {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.proxyToken, "the proxy token helper could not be executed");
    }
    if (result.code !== 0) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.proxyToken, "the proxy token helper failed", {
        exitCode: result.code ?? -1
      });
    }
    const token = tokenFrom(result.stdout);
    if (token === undefined) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.proxyToken, "the proxy token helper returned no token");
    }
    return token;
  }

  async function revokeToken(restrictedEgress, attemptId) {
    const argv = tokenArgv(restrictedEgress, attemptId, ["--revoke"]);
    const result = await deps.run(argv, { timeoutMs: 30_000 });
    if (result.code !== 0) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.proxyToken, "the proxy token could not be revoked", {
        exitCode: result.code ?? -1
      });
    }
  }

  async function destroyBridge(restrictedEgress, attemptId, podmanBinary) {
    if (restrictedEgress.bridgeOwner === "external") return;
    let argv;
    if (restrictedEgress.bridgeOwner === "helper") {
      argv = [
        ...restrictedEgress.elevation,
        restrictedEgress.bridgeHelperPath,
        "destroy",
        "--bridge",
        attemptId,
        "--subnet",
        restrictedEgress.bridgeSubnet,
        "--gateway",
        restrictedEgress.bridgeGateway,
        "--mode",
        restrictedEgress.attachMode ?? "bridge_name"
      ];
    } else {
      argv = [podmanBinary, "network", "rm", "--force", attemptId];
    }
    const result = await deps.run(argv, { timeoutMs: 30_000 });
    if (result.code !== 0 && result.notFound !== true) {
      throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.bridgeMissing, "the attempt bridge could not be removed", {
        exitCode: result.code ?? -1
      });
    }
  }

  return {
    /**
     * Run the ordered pre-create checks and return the per-attempt identity,
     * bridge and container proxy environment. Throws a typed restrictedEgress error and
     * rolls back anything it created before the caller creates a container.
     */
    async prepare({ runId, restrictedEgress, podmanBinary }) {
      const attemptId = deriveAttemptId(runId);
      let bridgeCreated = false;
      let tokenRegistered = false;

      try {
        await runGate(restrictedEgress);

        let bridge = await deps.inspectBridge(attemptId).catch(() => ({ exists: false }));
        if (bridge === null || bridge.exists !== true) {
          await createBridge(restrictedEgress, attemptId, podmanBinary);
          bridgeCreated = true;
        }
        await verifyBridge(restrictedEgress, attemptId);
        await verifyNetns(restrictedEgress, attemptId);

        let healthy = false;
        try {
          // The helper returns as soon as systemd reports the unit active,
          // which for Type=simple is before the Python proxy has bound its
          // socket (~250 ms on this host). Poll for a bounded window so a
          // freshly started singleton proxy is not reported unavailable.
          healthy = await deps.probeTcp(restrictedEgress.bridgeGateway, restrictedEgress.proxyPort, 10_000);
        } catch {
          healthy = false;
        }
        if (healthy !== true) {
          throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.proxyUnavailable, "the egress proxy is not reachable on the bridge gateway");
        }

        const token = await registerToken(restrictedEgress, attemptId);
        tokenRegistered = true;

        const proxyUrl = `http://${attemptId}:${token}@${restrictedEgress.bridgeGateway}:${restrictedEgress.proxyPort}`;
        const env = {
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          NO_PROXY: restrictedEgress.noProxy,
          NODE_USE_ENV_PROXY: "1"
        };

        const attachMode = restrictedEgress.attachMode ?? "bridge_name";
        return {
          attemptId,
          bridgeName: attemptId,
          // `netns` starts the container with `--network=host` inside the
          // disposable namespace; `bridge_name` attaches by bridge name.
          attachMode,
          networkName: attachMode === "netns" ? "host" : attemptId,
          netnsName: attachMode === "netns" ? attemptId : undefined,
          bridgeCreatedByAdapter: bridgeCreated,
          env
        };
      } catch (error) {
        if (tokenRegistered) {
          await revokeToken(restrictedEgress, attemptId).catch(() => {});
        }
        if (bridgeCreated) {
          await destroyBridge(restrictedEgress, attemptId, podmanBinary).catch(() => {});
        }
        throw error;
      }
    },

    /**
     * Revoke this attempt's token and remove its exact bridge. Idempotent; only
     * a bridge the adapter created is removed. Never prunes or matches a glob.
     */
    async cleanup({ attemptId, restrictedEgress, podmanBinary, bridgeCreatedByAdapter }) {
      if (!ATTEMPT_RE.test(attemptId ?? "")) {
        throw restrictedEgressError(RESTRICTED_EGRESS_ERRORS.profile, "cleanup attempt id is invalid");
      }
      let firstError;
      try {
        await revokeToken(restrictedEgress, attemptId);
      } catch (error) {
        firstError = firstError ?? error;
      }
      if (bridgeCreatedByAdapter === true) {
        try {
          await destroyBridge(restrictedEgress, attemptId, podmanBinary);
        } catch (error) {
          firstError = firstError ?? error;
        }
      }
      if (firstError !== undefined) throw firstError;
    }
  };
}

/** Real command runner: spawn argv directly, never through a shell. */
export function createRealRunner() {
  return {
    run(argv, options = {}) {
      const [bin, ...args] = argv;
      const timeoutMs = options.timeoutMs ?? 30_000;
      return new Promise((resolve) => {
        let child;
        try {
          child = spawn(bin, args, {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, ...(options.env ?? {}) }
          });
        } catch (error) {
          resolve({ code: null, stdout: "", stderr: String(error) });
          return;
        }
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ code: null, stdout, stderr: `${stderr}${String(error)}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });
    }
  };
}

/** Read-only bridge inspection using sysfs plus `ip` (no host change). */
export function createRealBridgeInspector(runner, deps = {}) {
  // Accept either a bare run function or a { run } runner. The production
  // factory passes the runner object; treating that as a function made every
  // restricted probe fail with "the attempt bridge could not be inspected".
  const run = typeof runner === "function" ? runner : runner?.run;
  if (typeof run !== "function") {
    throw new TypeError("bridge inspector requires a run function or a { run } runner");
  }
  const ipBinary = process.env.PAPERCLIP_IP_BINARY ?? "/sbin/ip";
  const exists = deps.exists ?? ((path) => fs.existsSync(path));
  return {
    async inspectBridge(name) {
      if (!/^pc-eg-[A-Za-z0-9_.-]{1,60}$/.test(name)) return { exists: false };
      if (!exists(`/sys/class/net/${name}/bridge`)) return { exists: false };
      const addr = await run([ipBinary, "-o", "-4", "addr", "show", "dev", name], { timeoutMs: 5_000 });
      let gateway;
      if (addr.code === 0) {
        const match = /\binet (\d{1,3}(?:\.\d{1,3}){3})\//.exec(addr.stdout);
        if (match !== null) gateway = match[1];
      }
      const v4 = await run([ipBinary, "route", "show", "default", "dev", name], { timeoutMs: 5_000 });
      const v6 = await run([ipBinary, "-6", "route", "show", "default", "dev", name], { timeoutMs: 5_000 });
      const hasDefault = (v4.code === 0 && v4.stdout.trim().length > 0) || (v6.code === 0 && v6.stdout.trim().length > 0);
      return { exists: true, internal: !hasDefault, gateway };
    }
  };
}

function connectOnce(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * TCP health probe for the freshly started proxy. The helper requires the unit
 * to be `active`, but `active` for Type=simple is set at exec, before the
 * Python listener binds. Retry until the bounded `timeoutMs` budget expires
 * instead of a single connect so a healthy-but-still-starting proxy is not
 * misreported as `restricted_egress_proxy_unavailable`.
 *
 * `connectOnce`, `now` and `sleep` are injectable so the retry logic is unit
 * tested without touching a socket.
 */
export function createTcpProbe(options = {}) {
  const attempt = options.connectOnce ?? connectOnce;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  return {
    async probeTcp(host, port, timeoutMs) {
      const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 2_000;
      const deadline = now() + budget;
      for (;;) {
        const remaining = Math.max(1, deadline - now());
        if (await attempt(host, port, Math.min(remaining, 750))) return true;
        if (now() >= deadline) return false;
        await sleep(Math.min(150, Math.max(1, deadline - now())));
      }
    }
  };
}

export function createRealEgress() {
  const runner = createRealRunner();
  const inspector = createRealBridgeInspector(runner);
  const probe = createTcpProbe();
  return createRestrictedEgress({
    run: runner.run,
    inspectBridge: inspector.inspectBridge,
    probeTcp: probe.probeTcp
  });
}
