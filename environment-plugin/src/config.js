/**
 * Fail-closed configuration validation for the rootless-Podman sandbox provider.
 *
 * The host strips most of its own envelope (`provider`, `streamRunLogs`) before
 * calling the driver hooks, but the config it hands them is not always the
 * acquire-time config. On teardown the host rebuilds the provider config from
 * the full lease record, so the plugin also receives its own bookkeeping fields
 * (`driver`, `pluginId`, `leaseController`, `pendingCleanup*`, ...) and the
 * `agentId`/`sandboxName` ownership fields. None of these are provider options;
 * they are recognized here only to be discarded, so they never reach the
 * normalized profile. Anything else that is not a known provider field is
 * rejected, and nothing that would widen the container profile is accepted.
 */

/** The only image this driver will start. */
export const PINNED_IMAGE_DIGEST =
  "sha256:304ccf2b318c1611c32e4eb732ee08d00ed55ad2e901169e5886d6df0d32fa8f";
export const PINNED_RUNTIME_IMAGE =
  `ghcr.io/reytech-foundry/paperclip-podman-runtime@${PINNED_IMAGE_DIGEST}`;

/** Documented tmpfs workspace bounds (MiB). Mirrors plugin.manifest.json. */
export const WORKSPACE_SIZE_MIN_MB = 64;
export const WORKSPACE_SIZE_MAX_MB = 65536;

const PINNED_IMAGE_RE = /^[^@\s]+@(sha256:[a-f0-9]{64})$/;
const ABSOLUTE_PATH_RE = /^\/[^\0]*$/;

/**
 * Host-injected envelope fields that the provider must accept and then drop.
 * They are recognized (so they are not reported as unknown options) but are
 * deliberately not copied into the normalized config, because they are not
 * provider options and must not reach the container profile.
 */
const IGNORED_HOST_ENVELOPE_KEYS = new Set(["agentId", "sandboxName"]);

/**
 * Host bookkeeping fields carried by the lease record. The host rebuilds the
 * provider config from lease metadata before realize/acquire and before
 * `onEnvironmentDestroyLease` / release / stop, so these keys arrive alongside
 * the provider options. `workspaceRealization` is written by the host's remote
 * workspace preparation; `reusableSandboxLease` records a reusable-lease scope.
 * Like the envelope keys, they are accepted and dropped rather than retained;
 * an unrecognized key is still rejected fail-closed.
 */
const IGNORED_HOST_BOOKKEEPING_KEYS = new Set([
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

/** Keys the host owns and re-applies after plugin normalization. */
const HOST_OWNED_KEYS = new Set([
  "reuseLease",
  "timeoutMs",
  "runnerLifecycleMode",
  "runnerIdleTimeoutMs",
  "warmRunnerIdleTimeoutMs",
  "runnerReconnectGraceMs",
  "archiveOnRelease"
]);

/** Keys that would widen the container profile; their presence is a refusal. */
const FORBIDDEN_KEYS = [
  "privileged",
  "capAdd",
  "cap-add",
  "devices",
  "device",
  "userns",
  "pid",
  "ipc",
  "securityOpt",
  "security-opt",
  "volume",
  "volumes",
  "mount",
  "mounts",
  "hostMounts",
  "bind",
  "network",
  "net",
  "selinuxOpt",
  "sysctl",
  "ulimit",
  "hook",
  "hooks"
];

const ALLOWED_KEYS = new Set([
  "image",
  "runtimeDir",
  "cgroupRoot",
  "podmanBinary",
  "rootless",
  "networkMode",
  "restrictedEgress",
  "cpuLimit",
  "memoryLimitMb",
  "pidsLimit",
  "remoteCwd",
  "workspaceSizeMb",
  "subuidUser",
  ...HOST_OWNED_KEYS
]);

/** The only two network profiles; anything else is refused before create. */
export const NETWORK_MODES = Object.freeze(["none", "restricted_egress"]);

const RESTRICTED_EGRESS_KEYS = new Set([
  "policyGatePath",
  "varsPath",
  "proxyUser",
  "proxyPort",
  "bridgeSubnet",
  "bridgeGateway",
  "bridgeOwner",
  "bridgeHelperPath",
  "attachMode",
  "netnsDir",
  "tokenPython",
  "tokenHelperPath",
  "tokenTtlSeconds",
  "noProxy",
  "elevation"
]);

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CIDR_RE = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/=+,-]{0,127}$/;
/** Elevation prefixes may be short flags (e.g. `sudo -n`), never shell text. */
const SAFE_ARG_RE = /^-{0,2}[A-Za-z0-9][A-Za-z0-9_.:@/=+,-]{0,63}$/;

function parseIpv4(value) {
  const match = IPV4_RE.exec(typeof value === "string" ? value : "");
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function cidrContainsAddress(cidr, address) {
  const match = CIDR_RE.exec(cidr);
  if (match === null) return false;
  const bits = Number(match[2]);
  if (bits < 0 || bits > 32) return false;
  const base = parseIpv4(match[1]);
  const ip = parseIpv4(address);
  if (base === null || ip === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) >>> 0 === (base & mask) >>> 0;
}

function validateRestrictedEgress(raw, networkMode, errors) {
  if (raw === undefined) {
    if (networkMode === "restricted_egress") {
      errors.push("config.restrictedEgress is required when networkMode is restricted_egress");
    }
    return undefined;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push("config.restrictedEgress must be an object");
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!RESTRICTED_EGRESS_KEYS.has(key)) errors.push(`config.restrictedEgress.${key} is not a recognized option`);
  }

  const restrictedEgress = {};
  const absolutePath = (key) => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !/^\/[^\0\s]+$/.test(value) || value === "/") {
      errors.push(`config.restrictedEgress.${key} must be an absolute path with no whitespace`);
      return undefined;
    }
    return value;
  };
  const requiredPath = (key) => {
    const value = absolutePath(key);
    if (value === undefined && raw[key] === undefined) {
      errors.push(`config.restrictedEgress.${key} is required`);
    }
    return value;
  };

  restrictedEgress.policyGatePath = requiredPath("policyGatePath");
  restrictedEgress.varsPath = requiredPath("varsPath");
  restrictedEgress.tokenHelperPath = requiredPath("tokenHelperPath");
  restrictedEgress.tokenPython = raw.tokenPython === undefined ? "/usr/bin/python3" : absolutePath("tokenPython");

  if (typeof raw.proxyUser !== "string" || !SAFE_TOKEN_RE.test(raw.proxyUser)) {
    errors.push("config.restrictedEgress.proxyUser must be a safe account name");
  } else {
    restrictedEgress.proxyUser = raw.proxyUser;
  }

  if (!Number.isInteger(raw.proxyPort) || raw.proxyPort < 1 || raw.proxyPort > 65535) {
    errors.push("config.restrictedEgress.proxyPort must be an integer 1..65535");
  } else {
    restrictedEgress.proxyPort = raw.proxyPort;
  }

  if (typeof raw.bridgeSubnet !== "string") {
    errors.push("config.restrictedEgress.bridgeSubnet must be an IPv4 CIDR");
  } else {
    const match = CIDR_RE.exec(raw.bridgeSubnet);
    const bits = match === null ? -1 : Number(match[2]);
    if (match === null || bits < 16 || bits > 29) {
      errors.push("config.restrictedEgress.bridgeSubnet must be an IPv4 CIDR between /16 and /29");
    } else {
      restrictedEgress.bridgeSubnet = raw.bridgeSubnet;
    }
  }

  if (parseIpv4(raw.bridgeGateway) === null) {
    errors.push("config.restrictedEgress.bridgeGateway must be an IPv4 address");
  } else if (restrictedEgress.bridgeSubnet !== undefined && !cidrContainsAddress(restrictedEgress.bridgeSubnet, raw.bridgeGateway)) {
    errors.push("config.restrictedEgress.bridgeGateway must be inside bridgeSubnet");
  } else {
    restrictedEgress.bridgeGateway = raw.bridgeGateway;
  }

  const bridgeOwner = raw.bridgeOwner ?? "helper";
  if (bridgeOwner !== "helper" && bridgeOwner !== "adapter" && bridgeOwner !== "external") {
    errors.push('config.restrictedEgress.bridgeOwner must be "helper", "adapter" or "external"');
  } else {
    restrictedEgress.bridgeOwner = bridgeOwner;
  }
  if (bridgeOwner === "helper") {
    restrictedEgress.bridgeHelperPath = requiredPath("bridgeHelperPath");
  } else if (raw.bridgeHelperPath !== undefined) {
    restrictedEgress.bridgeHelperPath = absolutePath("bridgeHelperPath");
  }

  const attachMode = raw.attachMode ?? "bridge_name";
  if (attachMode !== "bridge_name" && attachMode !== "netns") {
    errors.push('config.restrictedEgress.attachMode must be "bridge_name" or "netns"');
  } else {
    restrictedEgress.attachMode = attachMode;
  }
  if (attachMode === "netns" && bridgeOwner !== "helper") {
    errors.push('config.restrictedEgress.attachMode "netns" requires bridgeOwner "helper" (the root helper creates the namespace)');
  }

  if (raw.netnsDir === undefined) {
    restrictedEgress.netnsDir = "/run/netns";
  } else if (typeof raw.netnsDir !== "string" || !/^\/[^\0\s]+$/.test(raw.netnsDir) || raw.netnsDir === "/") {
    errors.push("config.restrictedEgress.netnsDir must be an absolute path with no whitespace");
  } else {
    restrictedEgress.netnsDir = raw.netnsDir;
  }

  if (!Number.isInteger(raw.tokenTtlSeconds) || raw.tokenTtlSeconds < 30 || raw.tokenTtlSeconds > 86400) {
    errors.push("config.restrictedEgress.tokenTtlSeconds must be an integer 30..86400 (15 minutes recommended)");
  } else {
    restrictedEgress.tokenTtlSeconds = raw.tokenTtlSeconds;
  }

  if (raw.noProxy === undefined) {
    restrictedEgress.noProxy = "127.0.0.1,localhost";
  } else if (typeof raw.noProxy !== "string" || raw.noProxy.length === 0 || /[\s\0]/.test(raw.noProxy)) {
    errors.push("config.restrictedEgress.noProxy must be a non-empty host list with no whitespace");
  } else {
    restrictedEgress.noProxy = raw.noProxy;
  }

  if (raw.elevation === undefined) {
    restrictedEgress.elevation = [];
  } else if (!Array.isArray(raw.elevation) || raw.elevation.length > 4) {
    errors.push("config.restrictedEgress.elevation must be an array of at most 4 safe tokens");
  } else if (raw.elevation.some((token) => typeof token !== "string" || !SAFE_ARG_RE.test(token))) {
    errors.push("config.restrictedEgress.elevation entries must be safe tokens");
  } else {
    restrictedEgress.elevation = [...raw.elevation];
  }

  return restrictedEgress;
}

export class ConfigError extends Error {
  constructor(message, code = "invalid_config") {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

export const DEFAULT_CONFIG = Object.freeze({
  runtimeDir: "/run/paperclip",
  podmanBinary: "/usr/bin/podman",
  rootless: true,
  networkMode: "none",
  remoteCwd: "/workspace",
  workspaceSizeMb: 4096
});

/**
 * Validate and normalize provider config.
 *
 * @param {Record<string, unknown>} input
 * @param {{ hostFacts: import("./host-facts.js").HostFacts }} deps
 * @returns {{ ok: boolean, errors: string[], warnings: string[], normalizedConfig?: Record<string, unknown> }}
 */
export function validateConfig(input, deps) {
  const errors = [];
  const warnings = [];
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input : {};

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.includes(key) && raw[key] !== undefined && raw[key] !== null) {
      errors.push(`config.${key} is not permitted by the rootless Podman profile`);
    }
  }

  for (const key of Object.keys(raw)) {
    if (
      !ALLOWED_KEYS.has(key) &&
      !FORBIDDEN_KEYS.includes(key) &&
      !IGNORED_HOST_ENVELOPE_KEYS.has(key) &&
      !IGNORED_HOST_BOOKKEEPING_KEYS.has(key)
    ) {
      errors.push(`config.${key} is not a recognized provider option`);
    }
  }

  const image = typeof raw.image === "string" ? raw.image.trim() : "";
  if (!image) {
    errors.push("config.image is required and must be a digest-pinned image");
  } else {
    const match = PINNED_IMAGE_RE.exec(image);
    if (!match) {
      errors.push("config.image must be pinned with @sha256:<64 hex characters>");
    } else if (image !== PINNED_RUNTIME_IMAGE) {
      errors.push(
        `config.image digest ${match[1]} is not the approved runtime image ${PINNED_IMAGE_DIGEST}`
      );
    }
  }

  const runtimeDir = typeof raw.runtimeDir === "string" && raw.runtimeDir.length > 0
    ? raw.runtimeDir
    : DEFAULT_CONFIG.runtimeDir;
  if (!ABSOLUTE_PATH_RE.test(runtimeDir) || runtimeDir === "/") {
    errors.push("config.runtimeDir must be an absolute path other than /");
  } else if (!deps?.hostFacts) {
    errors.push("cannot verify config.runtimeDir without host facts");
  } else if (!deps.hostFacts.runtimeDirReadableWritable(runtimeDir)) {
    errors.push(`config.runtimeDir ${runtimeDir} is not readable and writable by the service user`);
  }

  const cgroupRoot = typeof raw.cgroupRoot === "string" ? raw.cgroupRoot.trim() : "";
  if (!cgroupRoot) {
    errors.push("config.cgroupRoot is required: no delegated cgroup subtree was supplied");
  } else if (!ABSOLUTE_PATH_RE.test(cgroupRoot) || cgroupRoot === "/sys/fs/cgroup" || cgroupRoot === "/") {
    errors.push("config.cgroupRoot must be a delegated subtree, not the host cgroup root");
  } else if (!deps?.hostFacts) {
    errors.push("cannot verify config.cgroupRoot without host facts");
  } else if (!deps.hostFacts.cgroupDelegated(cgroupRoot)) {
    errors.push(`config.cgroupRoot ${cgroupRoot} is not a delegated cgroup subtree`);
  }

  const podmanBinary = typeof raw.podmanBinary === "string" && raw.podmanBinary.length > 0
    ? raw.podmanBinary
    : DEFAULT_CONFIG.podmanBinary;
  if (!ABSOLUTE_PATH_RE.test(podmanBinary) || /\s/.test(podmanBinary)) {
    errors.push("config.podmanBinary must be an absolute path with no whitespace");
  } else if (!deps?.hostFacts) {
    errors.push("cannot verify config.podmanBinary without host facts");
  } else if (!deps.hostFacts.binaryExecutable(podmanBinary)) {
    errors.push(`config.podmanBinary ${podmanBinary} is not an executable file`);
  }

  if (raw.rootless === false) {
    errors.push("config.rootless must remain true; rootful Podman is refused");
  }

  const networkMode = raw.networkMode ?? DEFAULT_CONFIG.networkMode;
  if (!NETWORK_MODES.includes(networkMode)) {
    errors.push(
      `config.networkMode ${String(networkMode)} is not permitted; only "none" and "restricted_egress" are accepted`
    );
  }
  const restrictedEgress = validateRestrictedEgress(raw.restrictedEgress, networkMode, errors);

  const subuidUser = typeof raw.subuidUser === "string" && raw.subuidUser.trim().length > 0
    ? raw.subuidUser.trim()
    : undefined;
  if (deps?.hostFacts) {
    const ids = deps.hostFacts.subidRanges(subuidUser);
    if (!ids?.subuid) errors.push("missing /etc/subuid range for the rootless Podman account");
    if (!ids?.subgid) errors.push("missing /etc/subgid range for the rootless Podman account");
  } else {
    errors.push("cannot verify subuid/subgid without host facts");
  }

  const remoteCwd = typeof raw.remoteCwd === "string" && raw.remoteCwd.length > 0
    ? raw.remoteCwd
    : DEFAULT_CONFIG.remoteCwd;
  if (!ABSOLUTE_PATH_RE.test(remoteCwd)) {
    errors.push("config.remoteCwd must be an absolute in-container path");
  }

  let workspaceSizeMb = DEFAULT_CONFIG.workspaceSizeMb;
  if (raw.workspaceSizeMb !== undefined) {
    if (
      Number.isInteger(raw.workspaceSizeMb) &&
      raw.workspaceSizeMb >= WORKSPACE_SIZE_MIN_MB &&
      raw.workspaceSizeMb <= WORKSPACE_SIZE_MAX_MB
    ) {
      workspaceSizeMb = raw.workspaceSizeMb;
    } else {
      errors.push(
        `config.workspaceSizeMb must be an integer between ${WORKSPACE_SIZE_MIN_MB} and ${WORKSPACE_SIZE_MAX_MB}`
      );
    }
  }

  const normalized = {
    image: image || undefined,
    runtimeDir,
    cgroupRoot: cgroupRoot || undefined,
    podmanBinary,
    rootless: true,
    networkMode,
    remoteCwd,
    workspaceSizeMb
  };
  if (restrictedEgress !== undefined) normalized.restrictedEgress = restrictedEgress;
  if (typeof raw.cpuLimit === "number" && Number.isFinite(raw.cpuLimit) && raw.cpuLimit > 0) {
    normalized.cpuLimit = raw.cpuLimit;
  } else if (raw.cpuLimit !== undefined) {
    errors.push("config.cpuLimit must be a positive number");
  }
  if (raw.memoryLimitMb !== undefined) {
    if (Number.isInteger(raw.memoryLimitMb) && raw.memoryLimitMb >= 128) {
      normalized.memoryLimitMb = raw.memoryLimitMb;
    } else {
      errors.push("config.memoryLimitMb must be an integer >= 128");
    }
  }
  if (raw.pidsLimit !== undefined) {
    if (Number.isInteger(raw.pidsLimit) && raw.pidsLimit >= 16) {
      normalized.pidsLimit = raw.pidsLimit;
    } else {
      errors.push("config.pidsLimit must be an integer >= 16");
    }
  }
  if (subuidUser) normalized.subuidUser = subuidUser;
  for (const key of HOST_OWNED_KEYS) {
    if (raw[key] !== undefined) normalized[key] = raw[key];
  }

  return errors.length > 0
    ? { ok: false, errors, warnings }
    : { ok: true, errors: [], warnings, normalizedConfig: normalized };
}
