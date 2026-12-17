/**
 * Podman invocation construction and the runner seam.
 *
 * The argv builders are pure. They are the only place the provider decides
 * which flags reach the engine, so the profile can be reviewed and tested
 * without an engine. The real runner spawns argv directly (no shell); tests
 * pass a fake runner that records argv and returns canned results.
 */

import { spawn } from "node:child_process";

/**
 * @typedef {{ code: number|null, signal?: string|null, stdout: string, stderr: string, timedOut: boolean, notFound?: boolean }} PodmanResult
 * @typedef {{ run(argv: string[], options?: { stdin?: string, timeoutMs?: number, env?: Record<string,string>, hostEnv?: Record<string,string> }): Promise<PodmanResult> }} PodmanRunner
 */

/**
 * Variables that Podman itself reads to locate its configuration, storage,
 * runtime directories and helper binaries. The exec environment is meant for
 * the *container*, so these must never be merged into the host Podman process:
 * a sandbox HOME/XDG path under /workspace would otherwise make Podman try to
 * create its own storage there and fail with `mkdir /workspace: permission
 * denied` before it reaches the container. They are forwarded to the container
 * by explicit value on argv instead (they are paths, not secrets).
 */
export const PODMAN_PROCESS_RESERVED_ENV = new Set([
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PATH",
  "CONTAINERS_CONF",
  "CONTAINERS_CONF_OVERRIDE",
  "CONTAINERS_STORAGE_CONF",
  "CONTAINERS_REGISTRIES_CONF",
  "CONTAINERS_POLICY",
  "CONTAINERS_HELPER_BINARY_DIR",
  "REGISTRY_AUTH_FILE",
  "REGISTRY_CONFIGURATION_PATH"
]);

/** @returns {PodmanRunner} */
export function createRealPodmanRunner() {
  return {
    run(argv, options = {}) {
      const [bin, ...args] = argv;
      const timeoutMs = options.timeoutMs ?? 30_000;
      return new Promise((resolve) => {
        let child;
        // Forward the container env by name only for ordinary variables; the
        // reserved set stays on the host values Podman needs for its own
        // config/storage (the container receives them via `--env KEY=VALUE`).
        const spawnEnv = { ...process.env };
        // The plugin host spawns this worker with a stripped environment, so
        // direct engine calls (rm/stop/inspect) would otherwise run without the
        // rootless session directory that the reviewed bridge helper sets for
        // create/start. Without it Podman cannot signal the sandbox ("could not
        // be stopped: operation not permitted") and leaves it wedged in
        // `stopping`. `hostEnv` pins the session vars the caller derived from
        // config, so create and teardown operate on the same rootless session.
        for (const [key, value] of Object.entries(options.hostEnv ?? {})) {
          if (typeof value === "string" && value.length > 0) spawnEnv[key] = value;
        }
        for (const [key, value] of Object.entries(options.env ?? {})) {
          if (PODMAN_PROCESS_RESERVED_ENV.has(key)) continue;
          spawnEnv[key] = value;
        }
        try {
          child = spawn(bin, args, {
            stdio: ["pipe", "pipe", "pipe"],
            env: spawnEnv
          });
        } catch (error) {
          resolve({ code: null, signal: null, stdout: "", stderr: String(error), timedOut: false });
          return;
        }
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs);
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ code: null, signal: null, stdout, stderr: `${stderr}${String(error)}`, timedOut });
        });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, stdout, stderr, timedOut });
        });
        if (options.stdin !== undefined) child.stdin.end(options.stdin);
        else child.stdin.end();
      });
    }
  };
}

/**
 * The pinned runtime image bakes HOME/XDG paths pointing at /tmp and, during the
 * image build, creates /tmp/.local, /tmp/.cache and /tmp/opencode owned by root.
 * The container mounts a fresh tmpfs over /tmp, but Podman copies the image's
 * /tmp contents into it, so those root-owned directories reappear and the uid
 * 1000 sandbox user cannot write its OpenCode data/log directory there
 * (PermissionDenied opening /tmp/.local/share/opencode/log/opencode.log).
 *
 * Point HOME and the XDG dirs at a fresh directory the sandbox user creates
 * itself. The adapter's own managed-auth/XDG paths are passed per exec and
 * still override these values when present.
 */
const SANDBOX_HOME_ENV = {
  HOME: "/tmp/agent-home",
  XDG_CONFIG_HOME: "/tmp/agent-home/.config",
  XDG_DATA_HOME: "/tmp/agent-home/.local/share",
  XDG_CACHE_HOME: "/tmp/agent-home/.cache",
  XDG_STATE_HOME: "/tmp/agent-home/.local/state"
};

/**
 * User-namespace flags for a container.
 *
 * The runtime image's USER is `1000:1000` (node). For containers Podman starts
 * in the normal rootless context, pin the mapping to the image uid
 * (`keep-id:uid=1000,gid=1000`) so the sandbox runs as the service account
 * (host uid 999) with no reliance on subordinate ids. Bare `keep-id` maps only
 * the service account's own id and leaves uid 1000 unmapped, so the pin is
 * required.
 *
 * For the `netns` attach mode the container is created with `--network=host`
 * and every Podman call runs inside the disposable namespace via the root
 * helper (`nsenter --net=... setpriv --reuid ...`). In that nested context a
 * single-mapping keep-id user namespace makes crun's `devpts` mount fail with
 * `mount devpts to dev/pts: Invalid argument` (the tty gid is not mapped). The
 * default rootless mapping already spans the subordinate range the config
 * requires, so omit `--userns` there: the in-container user is still `1000`,
 * Podman just maps it through the subuid range instead.
 *
 * @param {string} network
 * @returns {string[]}
 */
function usernsFlagsFor(network) {
  if (network === "host") return [];
  return ["--userns", "keep-id:uid=1000,gid=1000"];
}

/**
 * Rootless container creation argv. Every security-relevant flag is explicit so
 * an omitted input cannot silently inherit a wider default.
 *
 * @param {Record<string, any>} config normalized config
 * @param {{ containerName: string, labels?: Record<string, string>, networkName?: string, envNames?: string[], envFile?: string, activationBinds?: { source: string, target: string }[] }} identity
 * @returns {string[]}
 */
export function buildCreateArgv(config, identity) {
  const network = typeof identity.networkName === "string" && identity.networkName.length > 0
    ? identity.networkName
    : "none";
  const argv = [
    config.podmanBinary,
    "create",
    "--pull", "never",
    "--name", identity.containerName,
    "--network", network,
    ...usernsFlagsFor(network),
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    // No --cgroup-parent: the service account has no systemd user session, so
    // Podman falls back to cgroupfs and rejects an explicit systemd cgroup path.
    // The container inherits the delegated paperclip.service subtree it is born in.
    "--workdir", config.remoteCwd,
    "--tmpfs", `/tmp:rw,nosuid,nodev,size=64m`,
    // The runtime image runs as uid 1000 while the tmpfs would otherwise mount
    // root:root 0755, so the sandbox user cannot create its runtime dir. mode=1777
    // makes the per-run, single-tenant mount writable; keep nosuid,nodev.
    "--tmpfs", `${config.remoteCwd}:rw,nosuid,nodev,size=${config.workspaceSizeMb}m,mode=1777`,
    "--label", "io.paperclip.podman.managed=true",
    "--label", `io.paperclip.podman.driver=${identity.labels?.driverKey ?? ""}`,
    "--label", `io.paperclip.podman.run=${identity.labels?.runId ?? ""}`,
    "--label", `io.paperclip.podman.image=${config.image}`
  ];
  // the per-agent JWT bridge reads its non-secret per-agent config,
  // realm JWKS and public CA (`runtimeDir/config`) and the per-agent client key
  // (`runtimeDir/secrets`, 0600) from the staged host trees. Bind the calling
  // agent's own tree, read-only, over the bridge's flat paths so the configured
  // absolute paths still resolve, and nothing else: one sandbox exposes exactly
  // one credential set. The provider supplies only trees it verified exist (a
  // non-enrolled sandbox gets none); the list is never user-configurable and
  // config.js still refuses any user-supplied mount/volume, so the fail-closed
  // profile is preserved.
  for (const bind of identity.activationBinds ?? []) {
    const source = bind?.source;
    const target = bind?.target;
    if (
      typeof source === "string" && source.startsWith("/") && !source.includes(",") && !source.includes(":") &&
      typeof target === "string" && target.startsWith("/") && !target.includes(",") && !target.includes(":")
    ) {
      argv.push("--volume", `${source}:${target}:ro`);
    }
  }
  // Persist the per-attempt egress identity on the container so a release after
  // a worker restart (the in-memory map is gone) can still tear down exactly
  // this attempt's bridge and token, instead of stranding them.
  if (typeof identity.attemptId === "string" && identity.attemptId.length > 0) {
    argv.push("--label", `io.paperclip.podman.attempt=${identity.attemptId}`);
  }
  if (network !== "none") {
    // No working resolver in the sandbox; names are resolved by the proxy.
    // With `--network=host` (the netns netns attach) the container shares the
    // disposable namespace's resolver view, so no explicit DNS server is set.
    if (network !== "host") argv.push("--dns", "0.0.0.0");
    if (typeof identity.envFile === "string" && identity.envFile.length > 0) {
      // Pass values through a private (0600) env-file. The restricted attach is
      // wrapped in `sudo` + the root helper, both of which reset the process
      // environment, so `-e NAME` (which reads the value from the create
      // process) would arrive empty. The file keeps the per-attempt proxy token
      // out of the argv/process listing while still baking it into the container
      // config, where later `podman exec` calls inherit it.
      argv.push("--env-file", identity.envFile);
    } else {
      // Pass only the variable name on argv. Podman stores the value inherited
      // from the create process environment, so a token never appears in a host
      // process listing or the argv.
      for (const name of identity.envNames ?? []) argv.push("-e", name);
    }
  }
  // Container-level HOME/XDG defaults so a bare `podman exec` (no explicit env)
  // still finds a writable home instead of the image's root-owned /tmp paths.
  for (const [key, value] of Object.entries(SANDBOX_HOME_ENV)) {
    argv.push("--env", `${key}=${value}`);
  }
  if (config.cpuLimit !== undefined) argv.push("--cpus", String(config.cpuLimit));
  if (config.memoryLimitMb !== undefined) argv.push("--memory", `${config.memoryLimitMb}m`);
  if (config.pidsLimit !== undefined) argv.push("--pids-limit", String(config.pidsLimit));
  argv.push("--entrypoint", "/bin/sh", config.image, "-c", "while :; do sleep 3600; done");
  return argv;
}

export function buildStartArgv(config, containerName) {
  return [config.podmanBinary, "start", containerName];
}

export function buildStopArgv(config, containerName) {
  return [config.podmanBinary, "stop", "--time", "5", containerName];
}

export function buildRemoveArgv(config, containerName) {
  return [config.podmanBinary, "rm", "--force", "--time", "1", containerName];
}

export function buildInspectArgv(config, containerName) {
  return [config.podmanBinary, "container", "inspect", "--format", "{{.State.Status}}", containerName];
}

/** Read only the ownership label; used before a destructive rm. */
export function buildLabelInspectArgv(config, containerName) {
  return [
    config.podmanBinary,
    "container",
    "inspect",
    "--format",
    '{{ index .Config.Labels "io.paperclip.podman.managed" }}',
    containerName
  ];
}

/** List this driver's containers for one run id by its ownership labels. */
export function buildListRunArgv(config, runId) {
  return [
    config.podmanBinary,
    "ps",
    "-a",
    "--filter",
    "label=io.paperclip.podman.managed=true",
    "--filter",
    `label=io.paperclip.podman.run=${runId}`,
    "--format",
    "{{.Names}}"
  ];
}

/** Read the persisted per-attempt egress identity; used to recover teardown. */
export function buildAttemptLabelInspectArgv(config, containerName) {
  return [
    config.podmanBinary,
    "container",
    "inspect",
    "--format",
    '{{ index .Config.Labels "io.paperclip.podman.attempt" }}',
    containerName
  ];
}

export function buildVersionArgv(config) {
  return [config.podmanBinary, "--version"];
}

export function buildInfoArgv(config) {
  return [config.podmanBinary, "info", "--format", "json"];
}

export function buildImageInspectArgv(config) {
  return [config.podmanBinary, "image", "inspect", "--format", "{{.Digest}}", config.image];
}

/**
 * @param {Record<string, any>} config
 * @param {string} containerName
 * @param {{ command: string, args?: string[], cwd?: string, env?: Record<string,string> }} exec
 */
export function buildExecArgv(config, containerName, exec) {
  // `-i` attaches this process's stdin to the in-container command. The host
  // workspace-sync fallback feeds its script over stdin (`sh -s`), so without
  // `-i` the script is never delivered and the remote side exits 0 with empty
  // output. `-i` does not add a TTY and does not change isolation.
  const argv = [config.podmanBinary, "exec", "-i"];
  if (exec.cwd) argv.push("--workdir", exec.cwd);
  // Values may be credentials, so they must not appear on the Podman argv in a
  // process listing. On the direct path ordinary variables are passed by name
  // only and Podman reads the value from its own process environment, which the
  // runner sets per exec. Through `sudo` + the bridge helper that process
  // environment is reset, so `--env NAME` would arrive empty; the restricted
  // path therefore passes the same ordinary variables through a private
  // `--env-file` instead. Podman-reserved variables (HOME, XDG_*, TMPDIR, PATH,
  // ...) are always passed by explicit value because they must not leak into
  // Podman's own environment; they are filesystem paths, not credentials.
  const envFile = typeof exec.envFile === "string" && exec.envFile.length > 0 ? exec.envFile : undefined;
  if (envFile !== undefined) argv.push("--env-file", envFile);
  for (const [key, value] of Object.entries(exec.env ?? {})) {
    if (PODMAN_PROCESS_RESERVED_ENV.has(key)) {
      if (value !== undefined && value !== null) argv.push("--env", `${key}=${value}`);
      continue;
    }
    if (envFile !== undefined) continue;
    argv.push("--env", key);
  }
  argv.push(containerName, exec.command, ...(exec.args ?? []));
  return argv;
}
