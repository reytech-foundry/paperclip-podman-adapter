/**
 * Worker definition for the rootless-Podman sandbox provider.
 *
 * Hooks implemented:
 *   setup, onHealth, onEnvironmentValidateConfig, onEnvironmentProbe,
 *   onEnvironmentAcquireLease, onEnvironmentReleaseLease,
 *   onEnvironmentStopLease, onEnvironmentDestroyLease,
 *   onEnvironmentInspectLease, onEnvironmentRealizeWorkspace,
 *   onEnvironmentExecute.
 *
 * Reuse, native sync, interactive setup, login PTY, Runner task execution and
 * duplex streaming are deliberately absent. The manifest declares them false,
 * so the host intersects the declaration with the worker's verified methods and
 * must resolve them false.
 */

import { definePlugin, PluginEnvironmentStopError } from "@paperclipai/plugin-sdk";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, PINNED_IMAGE_DIGEST } from "./config.js";
import { createRealEgress } from "./egress.js";
import {
  inspectStagedOpencodeConfig,
  OpencodeConfigError,
  reconcileOpencodeExecEnv
} from "./opencodeConfig.js";
import { createRealHostFacts } from "./host-facts.js";
import {
  buildAttemptLabelInspectArgv,
  buildCreateArgv,
  buildExecArgv,
  buildImageInspectArgv,
  buildInfoArgv,
  buildInspectArgv,
  buildLabelInspectArgv,
  buildListRunArgv,
  buildRemoveArgv,
  buildStartArgv,
  buildStopArgv,
  buildVersionArgv,
  createRealPodmanRunner,
  PODMAN_PROCESS_RESERVED_ENV
} from "./podman.js";

const LEASE_SCHEME = "podman://";
const ATTEMPT_RE = /^pc-eg-[a-f0-9]{8}$/;

/**
 * Write the per-attempt proxy environment to a private env-file for
 * `podman create --env-file`. A unique 0700 temp dir keeps the short-lived
 * token out of argv and out of any process listing; the caller removes the
 * directory immediately after create. The helper's `podman` passthrough runs as
 * the service user, which owns this file, so no root read is needed.
 *
 * @param {{ env: Record<string,string> }} prepared
 * @returns {Promise<{ dir: string, file: string }>}
 */
async function writeEgressEnvFile(prepared) {
  const dir = await mkdtemp(join(tmpdir(), "pc-eg-"));
  const file = join(dir, "proxy.env");
  const body = Object.entries(prepared.env)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  await writeFile(file, `${body}\n`, { mode: 0o600 });
  return { dir, file };
}

async function removeEgressEnvFile(envFile) {
  if (envFile === undefined) return;
  await rm(envFile.dir, { recursive: true, force: true }).catch(() => {});
}

/** Opaque identifier safe to use as a single path segment (no traversal). */
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * per-agent activation binds. Host preparation stages one credential tree
 * per sandboxed agent under `<runtimeDir>/agents/<agentId>/`, with the agent's
 * own bridge config + realm JWKS + public CA + opencode config in `config/`
 * and its 0600 client key in `secrets/`. Bind exactly those two subdirectories,
 * read-only, at the bridge's flat paths (`<runtimeDir>/config` and
 * `<runtimeDir>/secrets`) so the configured absolute paths still resolve inside
 * the sandbox.
 *
 * This replaces the behaviour of binding the whole shared `config/`
 * and `secrets/` trees: that exposed every enrolled agent's key (including to
 * the credential-capable sandbox uid) because the keys are readable there.
 * Here one sandbox sees only its own credential set. A missing or invalid
 * `agentId`, or an unstaged tree, binds nothing (fail closed) rather than
 * falling back to the shared trees. The returned list is never user-configurable
 * and config.js still refuses any user-supplied mount/volume.
 *
 * @param {string} runtimeDir
 * @param {string | undefined | null} agentId
 * @returns {{ source: string, target: string }[]}
 */
export function activationBindDirs(runtimeDir, agentId) {
  if (typeof runtimeDir !== "string" || !runtimeDir.startsWith("/") || runtimeDir === "/") return [];
  if (typeof agentId !== "string" || !AGENT_ID_RE.test(agentId)) return [];

  const agentsRoot = join(runtimeDir, "agents");
  const agentBase = join(agentsRoot, agentId);
  try {
    // The agent directory itself must be a real directory, never a symlink.
    if (!lstatSync(agentBase).isDirectory()) return [];
  } catch {
    return [];
  }
  const binds = [];
  for (const sub of ["config", "secrets"]) {
    const source = join(agentBase, sub);
    try {
      // Reject a symlinked (or otherwise non-directory) tree so a staged link
      // cannot re-expose a sibling's files.
      if (!lstatSync(source).isDirectory()) continue;
      const realRoot = realpathSync(agentsRoot);
      const realSource = realpathSync(source);
      const prefix = realRoot.endsWith("/") ? realRoot : `${realRoot}/`;
      if (!realSource.startsWith(prefix) || realSource === realRoot) continue;
      binds.push({ source, target: join(runtimeDir, sub) });
    } catch {
      // Not staged on this host; bind nothing for this subdirectory.
    }
  }
  return binds;
}

/**
 * Validate the staged per-agent OpenCode configuration and return the
 * in-container path the managed session must load through OPENCODE_CONFIG.
 *
 * Paperclip connection routing passes provider/model configuration in
 * OPENCODE_CONFIG_CONTENT and may leave OPENCODE_CONFIG empty. OpenCode loads
 * OPENCODE_CONFIG as an additional merge layer, so pointing it at the staged
 * file keeps the provider configuration while adding the local agentgateway
 * MCP bridge. Fail closed if a staged config directory has no enabled bridge
 * entry: an enrolled sandbox must never silently start without its MCP server.
 *
 * @param {string} runtimeDir
 * @param {{ source: string, target: string }[]} binds
 * @returns {string | undefined}
 */
function readStagedOpencodeConfig(runtimeDir, binds) {
  const configBind = (binds ?? []).find((bind) => bind?.target === join(runtimeDir, "config"));
  if (configBind === undefined) return undefined;
  const source = join(configBind.source, "opencode.json");
  let doc;
  try {
    doc = JSON.parse(readFileSync(source, "utf8"));
  } catch {
    throwObject("agent_opencode_config_invalid", "staged opencode.json is missing or not valid JSON");
  }
  let inspection;
  try {
    const caPath = join(configBind.source, "staging-ca-roots.pem");
    let stagingCaPath;
    try {
      if (lstatSync(caPath).isFile()) stagingCaPath = "/run/paperclip/config/staging-ca-roots.pem";
    } catch {
      stagingCaPath = undefined;
    }
    inspection = inspectStagedOpencodeConfig(doc, { stagingCaPath });
  } catch (error) {
    if (error instanceof OpencodeConfigError) throwObject(error.code, error.message);
    throw error;
  }
  return {
    path: join(runtimeDir, "config", "opencode.json"),
    inspection
  };
}

export function activationOpencodeConfig(runtimeDir, binds) {
  return readStagedOpencodeConfig(runtimeDir, binds)?.path;
}

/**
 * Write the per-exec environment to a private env-file for `podman exec
 * --env-file`. On the restricted (netns) path the exec runs through `sudo` +
 * the bridge helper, which resets the process environment, so `--env NAME`
 * (name-only) would arrive empty and drop any credential the host passes per
 * exec (for example the sandbox callback bridge token). The file keeps the
 * value out of argv and out of a process listing; the helper runs as the
 * service user, which owns the file. Reserved Podman-process variables are
 * excluded here and passed by explicit value in the argv builder.
 *
 * @param {Record<string,string> | undefined} env
 * @returns {Promise<{ dir: string, file: string } | undefined>}
 */
async function writeExecEnvFile(env) {
  const entries = Object.entries(env ?? {}).filter(([key, value]) =>
    !PODMAN_PROCESS_RESERVED_ENV.has(key) && value !== undefined && value !== null
  );
  if (entries.length === 0) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "pc-exec-"));
  const file = join(dir, "exec.env");
  const body = entries.map(([key, value]) => `${key}=${value}`).join("\n");
  await writeFile(file, `${body}\n`, { mode: 0o600 });
  return { dir, file };
}

/**
 * Build the plugin with injectable engine and host-fact seams.
 * Production uses the real runner and real read-only host probes; tests inject
 * a recording fake so nothing on the host is touched.
 *
 * @param {{ podmanRunner?: import("./podman.js").PodmanRunner, hostFacts?: import("./host-facts.js").HostFacts, egress?: ReturnType<import("./egress.js").createRestrictedEgress> }} [deps]
 */
export function createPodmanPlugin(deps = {}) {
  const runner = deps.podmanRunner ?? createRealPodmanRunner();
  const hostFacts = deps.hostFacts ?? createRealHostFacts();
  const egress = deps.egress ?? createRealEgress();
  /** Per-attempt egress state, keyed by container name, never persisted. */
  const egressLeases = new Map();
  /** Per-lease managed OpenCode config path for enrolled agents. */
  const activationConfigLeases = new Map();

  /** Last normalized config per company, used by event-driven cancel cleanup. */
  const companyConfigs = new Map();
  const subscribedCompanies = new Set();
  let pluginCtx = null;
  const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const SAFE_CONTAINER_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

  function rememberCompanyConfig(companyId, rawConfig) {
    if (typeof companyId !== "string" || companyId.length === 0) return;
    if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) return;
    const checked = validate(rawConfig);
    companyConfigs.set(companyId, checked.ok ? checked.normalizedConfig : { ...rawConfig });
  }

  function defaultCleanupConfig() {
    const runtimeDir =
      typeof process.env.XDG_RUNTIME_DIR === "string" && process.env.XDG_RUNTIME_DIR.length > 0
        ? process.env.XDG_RUNTIME_DIR
        : "/run/paperclip";
    return {
      podmanBinary: "/usr/bin/podman",
      runtimeDir,
      rootless: true,
      networkMode: "none"
    };
  }

  function ensureCancelSubscription(ctxArg, companyId) {
    if (!ctxArg?.events || typeof ctxArg.events.on !== "function") return;
    if (typeof companyId !== "string" || companyId.length === 0) return;
    if (subscribedCompanies.has(companyId)) return;
    subscribedCompanies.add(companyId);
    try {
      ctxArg.events.on("agent.run.cancelled", { companyId }, async (event) => {
        await cleanupCancelledRun(companyId, event);
      });
    } catch (error) {
      subscribedCompanies.delete(companyId);
      ctxArg.logger?.warn?.("could not subscribe to agent.run.cancelled", {
        companyId,
        error: String(error)
      });
    }
  }

  function touchCompany(params) {
    const companyId = params?.companyId;
    if (typeof companyId !== "string" || companyId.length === 0) return;
    rememberCompanyConfig(companyId, params.config);
    ensureCancelSubscription(pluginCtx, companyId);
  }

  /**
   * Stock Paperclip publishes `agent.run.cancelled` when a prompt cancel writes
   * the terminal run status. Remove every container this driver owns for that
   * run (and its restricted-egress resources) by the io.paperclip.podman.run label, so
   * cancellation does not wait for the in-flight execute to settle and leaves
   * no residual sandbox. Idempotent: a repeated event finds nothing to remove.
   */
  async function cleanupCancelledRun(companyId, event) {
    const payloadRunId = event?.payload?.runId;
    const runId =
      typeof payloadRunId === "string" && payloadRunId.length > 0
        ? payloadRunId
        : typeof event?.entityId === "string"
          ? event.entityId
          : undefined;
    if (runId === undefined || !SAFE_RUN_ID_RE.test(runId)) return;
    const config = { ...defaultCleanupConfig(), ...(companyConfigs.get(companyId) ?? {}) };
    let listed;
    try {
      listed = await runHostPodman(config, buildListRunArgv(config, runId), { timeoutMs: 15_000 });
    } catch {
      return;
    }
    if (listed.code !== 0) return;
    const names = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((name) => SAFE_CONTAINER_NAME_RE.test(name));
    for (const name of names) {
      try {
        await destroyLeaseResources(config, name);
      } catch (error) {
        pluginCtx?.logger?.warn?.("cancel cleanup failed for container", {
          companyId,
          runId,
          container: name,
          error: String(error?.message ?? error)
        });
      }
      egressLeases.delete(name);
      activationConfigLeases.delete(name);
    }
  }

  function validate(config) {
    return validateConfig(config, { hostFacts });
  }

  async function cleanupEgress(config, containerName, attemptIdHint) {
    const record = egressLeases.get(containerName);
    if (record !== undefined) {
      await egress.cleanup(record);
      egressLeases.delete(containerName);
      return;
    }
    // The plugin worker may have restarted between acquire and release, so the
    // in-memory record is gone. Recover the attempt identity from the container
    // label or the lease metadata and still tear down the exact bridge and
    // token instead of stranding them.
    if (config?.networkMode !== "restricted_egress") return;
    const restrictedEgress = config.restrictedEgress ?? {};
    if (restrictedEgress.bridgeOwner === "external") return;
    const attemptId = attemptIdHint ?? (await recoverAttemptId(config, containerName));
    if (attemptId === undefined) return;
    await egress.cleanup({
      attemptId,
      restrictedEgress,
      podmanBinary: config.podmanBinary,
      bridgeCreatedByAdapter: true
    });
  }

  /** Read the persisted per-attempt egress identity from the container label. */
  async function readAttemptLabel(config, containerName) {
    const result = await runHostPodman(config, buildAttemptLabelInspectArgv(config, containerName), {
      timeoutMs: 15_000
    });
    if (result.code !== 0) return undefined;
    const value = result.stdout.trim();
    return ATTEMPT_RE.test(value) ? value : undefined;
  }

  async function recoverAttemptId(config, containerName) {
    // A missing container means teardown already ran (or there was never an
    // attempt), so there is nothing to recover. Only an existing container's
    // label identifies the bridge/token this worker must remove.
    return readAttemptLabel(config, containerName).catch(() => undefined);
  }

  /**
   * Destroy a lease without letting one stuck step strand residual state: the
   * container is force-removed (rm --force, not a graceful stop that can hang on
   * this runtime) and the exact bridge/token teardown always runs, even if the
   * container removal fails. The first error is surfaced after both attempts.
   */
  async function destroyLeaseResources(config, containerName, attemptIdHint) {
    const hint = ATTEMPT_RE.test(String(attemptIdHint ?? "")) ? attemptIdHint : undefined;
    const attemptId = config?.networkMode === "restricted_egress"
      ? (hint ?? await recoverAttemptId(config, containerName).catch(() => undefined))
      : undefined;
    let firstError;
    try {
      await removeContainer(config, containerName);
    } catch (error) {
      firstError = firstError ?? error;
    }
    try {
      await cleanupEgress(config, containerName, attemptId);
    } catch (error) {
      firstError = firstError ?? error;
    }
    activationConfigLeases.delete(containerName);
    if (firstError !== undefined) throw firstError;
  }

  /**
   * For a `netns` restricted attempt, every Podman call that must run inside
   * the disposable bridge namespace (create, start, exec) goes through the
   * reviewed root helper, which enters `/run/netns/<attempt>` and drops back to
   * the service user before running the podman binary. A plain host-context
   * `podman start` would put a `--network=host` container in the real host
   * network namespace, so this wrapper is mandatory, not an optimization.
   */
  function wrapPodman(config, argv, netnsName) {
    if (!netnsName) return argv;
    const restrictedEgress = config.restrictedEgress ?? {};
    return [
      ...(restrictedEgress.elevation ?? []),
      restrictedEgress.bridgeHelperPath,
      "podman",
      "--podman",
      argv[0],
      "--netns",
      netnsName,
      "--",
      ...argv.slice(1)
    ];
  }

  /**
   * Host session vars for direct Podman calls. The plugin host spawns the
   * worker with a stripped env (no HOME/XDG_RUNTIME_DIR). The reviewed bridge
   * helper sets these for create/start/exec, so any engine call made outside the
   * helper (rm/stop/inspect) must use the same rootless session or Podman cannot
   * signal the sandbox and wedges it in `stopping`. Derived from config so the
   * value is the environment's declared runtime dir, not the worker's ambient
   * env.
   */
  function podmanHostEnv(config) {
    const env = {};
    if (typeof config?.runtimeDir === "string" && config.runtimeDir.length > 0) {
      env.XDG_RUNTIME_DIR = config.runtimeDir;
    }
    try {
      env.HOME = homedir();
    } catch {
      // Keep the worker's inherited value if the account cannot be resolved.
    }
    env.TMPDIR = "/tmp";
    return env;
  }

  async function runPodman(config, argv, netnsName, options) {
    return runner.run(wrapPodman(config, argv, netnsName), {
      ...(options ?? {}),
      hostEnv: podmanHostEnv(config)
    });
  }

  /** Direct host-context Podman call (not wrapped in the bridge helper). */
  function runHostPodman(config, argv, options) {
    return runner.run(argv, {
      ...(options ?? {}),
      hostEnv: podmanHostEnv(config)
    });
  }

  function requireConfig(params) {
    const validated = validate(params.config);
    if (!validated.ok) {
      throwObject("invalid_config", validated.errors[0] ?? "invalid provider config");
    }
    return validated.normalizedConfig;
  }

  /**
   * Re-assert the host preconditions against the real engine. Config is only a
   * declaration; this is the boundary that actually refuses a rootful engine,
   * a non-Podman binary, or an unstaged image. Never pulls.
   *
   * @returns {Promise<{ok: true} | {ok: false, code: string, message: string}>}
   */
  async function checkEngineReady(config) {
    const version = await runHostPodman(config, buildVersionArgv(config), { timeoutMs: 15_000 });
    if (version.code !== 0 || !/^podman version\s+/i.test(version.stdout.trim())) {
      return {
        ok: false,
        code: "podman_binary_invalid",
        message: "podmanBinary did not report a Podman version"
      };
    }
    const info = await runHostPodman(config, buildInfoArgv(config), { timeoutMs: 15_000 });
    if (info.code !== 0) {
      return {
        ok: false,
        code: "podman_info_failed",
        message: "podman info exited non-zero; no reachable engine"
      };
    }
    let rootless = false;
    try {
      rootless = JSON.parse(info.stdout || "{}")?.host?.security?.rootless === true;
    } catch {
      rootless = false;
    }
    if (!rootless) {
      return {
        ok: false,
        code: "podman_not_rootless",
        message: "host.security.rootless was not true"
      };
    }
    const image = await runHostPodman(config, buildImageInspectArgv(config), { timeoutMs: 15_000 });
    if (image.code !== 0) {
      return {
        ok: false,
        code: "image_not_staged",
        message: "podman image inspect failed; the provider never pulls"
      };
    }
    if (image.stdout.trim() !== PINNED_IMAGE_DIGEST) {
      return {
        ok: false,
        code: "image_digest_mismatch",
        message: "the staged image digest does not match the approved runtime image"
      };
    }
    return { ok: true };
  }

  async function assertEngineReady(config) {
    const ready = await checkEngineReady(config);
    if (!ready.ok) throwObject(ready.code, ready.message);
  }

  async function inspectState(config, containerName) {
    const result = await runHostPodman(config, buildInspectArgv(config, containerName), { timeoutMs: 15_000 });
    if (result.code !== 0) {
      if (result.notFound || /no such (container|object)/i.test(result.stderr)) return { kind: "absent" };
      return { kind: "error" };
    }
    const status = result.stdout.trim().toLowerCase();
    if (status === "running") return { kind: "running" };
    if (["created", "exited", "stopped", "paused", "configured"].includes(status)) return { kind: "present" };
    return { kind: "unknown" };
  }

  async function stopContainer(config, containerName, cancelActiveWork) {
    const argv = cancelActiveWork
      ? [config.podmanBinary, "kill", "--signal", "KILL", containerName]
      : buildStopArgv(config, containerName);
    const result = await runHostPodman(config, argv, { timeoutMs: 30_000 });
    if (result.code !== 0 && !(result.notFound || /no such (container|object)/i.test(result.stderr))) {
      throw new PluginEnvironmentStopError("resource_unrecoverable");
    }
  }

  async function removeContainer(config, containerName) {
    // Destructive path: only remove a container this driver owns. A missing
    // container is already gone; an unlabelled or foreign one is refused.
    const owned = await runHostPodman(config, buildLabelInspectArgv(config, containerName), { timeoutMs: 15_000 });
    if (owned.code !== 0) {
      if (owned.notFound || /no such (container|object)/i.test(owned.stderr)) return;
      throwObject("remove_failed", "could not verify container ownership before rm");
    }
    if (owned.stdout.trim() !== "true") {
      throwObject("unmanaged_container", "refusing to remove a container without the managed ownership label");
    }
    const result = await runHostPodman(config, buildRemoveArgv(config, containerName), { timeoutMs: 30_000 });
    if (result.code !== 0 && !(result.notFound || /no such (container|object)/i.test(result.stderr))) {
      throwObject("remove_failed", "podman rm failed; the container may still exist");
    }
  }

  async function removeQuietly(config, containerName) {
    try {
      await removeContainer(config, containerName);
    } catch {
      // Best-effort compensating delete. The acquire still fails.
    }
  }

  const plugin = definePlugin({
    multiCompanyConfig: true,
    async onConfigChanged(newConfig, context) {
      const companyId = context?.companyId ?? null;
      if (typeof companyId !== "string" || companyId.length === 0) return;
      rememberCompanyConfig(companyId, newConfig);
      ensureCancelSubscription(pluginCtx, companyId);
    },

    async setup(ctx) {
      pluginCtx = ctx;
      for (const companyId of companyConfigs.keys()) {
        ensureCancelSubscription(pluginCtx, companyId);
      }
      ctx.logger.info("Paperclip rootless Podman sandbox provider ready", {
        driverKey: "paperclip-podman",
        rootless: true
      });
    },

    async onHealth() {
      return {
        status: "ok",
        message: "Config validation and lease hooks are available; no engine call at startup."
      };
    },

    async onEnvironmentValidateConfig(params) {
      return validate(params.config);
    },

    async onEnvironmentProbe(params) {
      touchCompany(params);
      const validated = validate(params.config);
      if (!validated.ok) {
        return {
          ok: false,
          summary: "Rootless Podman provider config is invalid.",
          diagnostics: validated.errors.map((message) => ({
            severity: "error",
            code: "invalid_config",
            message
          }))
        };
      }
      const config = validated.normalizedConfig;
      const ready = await checkEngineReady(config);
      if (!ready.ok) {
        return {
          ok: false,
          summary: ready.message,
          diagnostics: [{ severity: "error", code: ready.code, message: ready.message }]
        };
      }
      return {
        ok: true,
        summary: "Rootless Podman engine and pinned image are ready.",
        metadata: {
          rootless: true,
          image: config.image,
          cgroupRoot: config.cgroupRoot
        }
      };
    },

    async onEnvironmentAcquireLease(params) {
      touchCompany(params);
      const validated = validate(params.config);
      if (!validated.ok) {
        throwObject("invalid_config", validated.errors[0] ?? "invalid provider config");
      }
      const config = validated.normalizedConfig;
      // Config is only a declaration. Re-assert the real engine at the acquire
      // boundary so a rootful engine, foreign binary, or unstaged image can
      // never reach create/start. Refusal is fail-closed.
      await assertEngineReady(config);
      const containerName = containerNameFor(params);
      const labels = { driverKey: params.driverKey, runId: params.runId };

      // Resolve the calling agent's activation binds and validate its staged
      // OpenCode MCP entry before creating any container or egress resource.
      const activationBinds = activationBindDirs(config.runtimeDir, params.agentId);
      const opencodeActivation = readStagedOpencodeConfig(config.runtimeDir, activationBinds);
      const opencodeConfigPath = opencodeActivation?.path;

      // `none`: no gate, no bridge, no proxy, no env change. `restricted_egress`
      // runs the ordered restricted egress checks before any container exists and fails
      // closed with a typed restricted_egress_* error.
      const restricted = config.networkMode === "restricted_egress";
      const prepared = restricted
        ? await egress.prepare({
            runId: params.runId,
            restrictedEgress: config.restrictedEgress,
            podmanBinary: config.podmanBinary
          })
        : undefined;

      const egressCleanupOnFailure = async () => {
        if (prepared === undefined) return;
        await egress
          .cleanup({
            attemptId: prepared.attemptId,
            restrictedEgress: config.restrictedEgress,
            podmanBinary: config.podmanBinary,
            bridgeCreatedByAdapter: prepared.bridgeCreatedByAdapter
          })
          .catch(() => {});
      };

      // The restricted attach runs create through `sudo` + the root helper,
      // which reset the process environment. Pass the proxy env via a private
      // env-file so it actually reaches the container config.
      let envFile;
      if (prepared !== undefined) {
        try {
          envFile = await writeEgressEnvFile(prepared);
        } catch (error) {
          await egressCleanupOnFailure();
          throw error;
        }
      }

      let created;
      try {
        created = await runPodman(
          config,
          buildCreateArgv(config, {
            containerName,
            labels,
            attemptId: prepared?.attemptId,
            networkName: prepared?.networkName ?? prepared?.bridgeName,
            envFile: envFile?.file,
            activationBinds
          }),
          prepared?.netnsName,
          {
            timeoutMs: 60_000
          }
        );
      } catch (error) {
        await removeEgressEnvFile(envFile);
        await egressCleanupOnFailure();
        throw error;
      }
      await removeEgressEnvFile(envFile);
      if (created.code !== 0) {
        await egressCleanupOnFailure();
        throwObject("create_failed", `podman create failed; nothing was started${podmanFailureDetail(created)}`);
      }

      if (prepared !== undefined) {
        egressLeases.set(containerName, {
          attemptId: prepared.attemptId,
          restrictedEgress: config.restrictedEgress,
          podmanBinary: config.podmanBinary,
          bridgeCreatedByAdapter: prepared.bridgeCreatedByAdapter,
          netnsName: prepared.netnsName
        });
      }

      const started = await runPodman(
        config,
        buildStartArgv(config, containerName),
        prepared?.netnsName,
        { timeoutMs: 60_000 }
      );
      if (started.code !== 0) {
        await removeQuietly(config, containerName);
        await cleanupEgress(config, containerName);
        throwObject("start_failed", `podman start failed; the partial container was removed${podmanFailureDetail(started)}`);
      }

      const state = await inspectState(config, containerName);
      if (state.kind !== "running") {
        await removeQuietly(config, containerName);
        await cleanupEgress(config, containerName);
        throwObject("not_running", "container did not reach running state; it was removed");
      }

      if (opencodeActivation !== undefined) {
        activationConfigLeases.set(containerName, opencodeActivation);
      }

      return {
        providerLeaseId: `${LEASE_SCHEME}${containerName}`,
        metadata: {
          sandboxName: containerName,
          image: config.image,
          provider: params.driverKey,
          remoteCwd: config.remoteCwd,
          rootless: true,
          ...(prepared?.attemptId ? { attemptId: prepared.attemptId } : {})
        }
        // No expiresAt: this provider does not enforce a lease bound, so the
        // SDK contract says to return no expiry rather than echo the request.
      };
    },

    async onEnvironmentReleaseLease(params) {
      touchCompany(params);
      if (!params.providerLeaseId) return;
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.providerLeaseId);
      if (params.resourceDisposition === "stop_and_retain") {
        await stopContainer(config, containerName, params.cancelActiveWork === true);
        await cleanupEgress(config, containerName);
        return { providerLeaseId: params.providerLeaseId, state: "stopped" };
      }
      await destroyLeaseResources(config, containerName, params.leaseMetadata?.attemptId);
      return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    },

    async onEnvironmentStopLease(params) {
      touchCompany(params);
      if (!params.providerLeaseId) {
        throw new PluginEnvironmentStopError("resource_unrecoverable");
      }
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.providerLeaseId);
      await stopContainer(config, containerName, params.cancelActiveWork === true);
      return { providerLeaseId: params.providerLeaseId, state: "stopped" };
    },

    async onEnvironmentDestroyLease(params) {
      touchCompany(params);
      if (!params.providerLeaseId) return;
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.providerLeaseId);
      await destroyLeaseResources(config, containerName, params.leaseMetadata?.attemptId);
      return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    },

    async onEnvironmentInspectLease(params) {
      touchCompany(params);
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.providerLeaseId);
      const state = await inspectState(config, containerName);
      return {
        providerLeaseId: params.providerLeaseId,
        state:
          state.kind === "running"
            ? "active"
            : state.kind === "present"
              ? "stopped"
              : state.kind === "absent"
                ? "destroyed"
                : "unknown"
      };
    },

    async onEnvironmentRealizeWorkspace(params) {
      touchCompany(params);
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.lease.providerLeaseId);
      const cwd = typeof params.workspace?.remotePath === "string" && params.workspace.remotePath.length > 0
        ? params.workspace.remotePath
        : config.remoteCwd;
      const result = await runPodman(
        config,
        buildExecArgv(config, containerName, {
          command: "sh",
          args: ["-c", `mkdir -p -- ${shellQuote(cwd)}`]
        }),
        egressLeases.get(containerName)?.netnsName,
        { timeoutMs: 30_000 }
      );
      if (result.code !== 0) {
        throwObject("realize_failed", "could not create the in-container workspace directory");
      }
      return { cwd, metadata: { sandboxName: containerName, provider: params.driverKey } };
    },

    async onEnvironmentExecute(params) {
      touchCompany(params);
      const config = requireConfig(params);
      const containerName = containerNameFromLease(params.lease.providerLeaseId);
      const netnsName = egressLeases.get(containerName)?.netnsName;
      // Managed OpenCode sessions load provider config from
      // OPENCODE_CONFIG_CONTENT; point OPENCODE_CONFIG at the agent's staged
      // MCP entry so OpenCode merges both instead of running without tools.
      const opencodeActivation = activationConfigLeases.get(containerName);
      const opencodeConfigPath = opencodeActivation?.path;
      let reconciledEnv = params.env;
      if (opencodeActivation !== undefined) {
        try {
          reconciledEnv = reconcileOpencodeExecEnv(params.env, opencodeActivation.inspection);
        } catch (error) {
          if (error instanceof OpencodeConfigError) throwObject(error.code, error.message);
          throw error;
        }
      }
      const execEnv = opencodeConfigPath === undefined
        ? reconciledEnv
        : { ...(reconciledEnv ?? {}), OPENCODE_CONFIG: opencodeConfigPath };
      // The restricted path runs Podman through `sudo` + the bridge helper,
      // which resets the process environment. Pass the per-exec env through a
      // private --env-file so values (for example the callback bridge token the
      // host supplies per exec) are not dropped before reaching the container.
      const execEnvFile = netnsName ? await writeExecEnvFile(execEnv) : undefined;
      let result;
      try {
        result = await runPodman(
          config,
          buildExecArgv(config, containerName, {
            command: params.command,
            args: params.args,
            cwd: params.cwd,
            env: execEnv,
            envFile: execEnvFile?.file
          }),
          netnsName,
          {
            stdin: params.stdin,
            timeoutMs: params.timeoutMs ?? 120_000,
            env: execEnv
          }
        );
      } finally {
        await removeEgressEnvFile(execEnvFile);
      }
      if (result.code === 125 && /no such container/i.test(result.stderr)) {
        throwObject("lease_gone", "the container for this lease no longer exists");
      }
      return {
        exitCode: result.code,
        signal: result.signal ?? null,
        timedOut: result.timedOut === true,
        stdout: result.stdout,
        stderr: result.stderr
      };
    }
  });

  return plugin;
}

function containerNameFor(params) {
  const raw = `pc-${params.runId ?? "run"}`;
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 63)
    .replace(/^[-.]/, "r");
}

function containerNameFromLease(providerLeaseId) {
  if (typeof providerLeaseId !== "string" || !providerLeaseId.startsWith(LEASE_SCHEME)) {
    throwObject("invalid_lease", "providerLeaseId is not a Podman lease owned by this driver");
  }
  const name = providerLeaseId.slice(LEASE_SCHEME.length);
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(name)) {
    throwObject("invalid_lease", "providerLeaseId has an invalid container name");
  }
  return name;
}

function throwObject(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/**
 * Fold the engine's own diagnostic into a thrown failure message.
 *
 * Without this the probe only ever surfaces the adapter's generic sentence
 * ("podman start failed"), which is not enough to tell a host runtime problem
 * (user-namespace/storage) from an adapter problem. The detail is sanitized so
 * a credential-bearing proxy URL can never leak into the recorded probe result,
 * collapsed to one line, and truncated.
 */
function podmanFailureDetail(result) {
  const raw = typeof result?.stderr === "string" ? result.stderr : "";
  const sanitized = raw
    // `http://user:secret@host` -> `http://<redacted>@host`
    .replace(/\/\/[^/\s@]+@/g, "//<redacted>@")
    .replace(/proxy_token=\S+/g, "proxy_token=<redacted>");
  // Podman emits three benign cgroupv2/systemd warnings on this host before
  // the real diagnostic. When collapsed to one line they consumed the whole
  // character budget, so the actual `Error:` line was cut off and the probe
  // looked like a mystery. Drop only those known warnings; keep everything
  // else (the meaningful error).
  const lines = sanitized.split(/\r?\n/);
  const meaningful = lines.filter((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return false;
    if (/level=warning\b/i.test(trimmed)) return false;
    if (/Falling back to --cgroup-manager/i.test(trimmed)) return false;
    return true;
  });
  const text = (meaningful.length > 0 ? meaningful : lines)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const code = result?.code;
  if (text.length === 0) {
    return typeof code === "number" ? ` (podman exit ${code})` : "";
  }
  const capped = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  return ` (podman exit ${code ?? "?"}: ${capped})`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
