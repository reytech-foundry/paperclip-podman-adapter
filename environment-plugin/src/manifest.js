/**
 * Paperclip plugin manifest for the rootless-Podman sandbox provider.
 *
 * Keep this file and plugin.manifest.json byte-equivalent in meaning. The test
 * suite parses both and asserts they are deep-equal, so the package cannot drift
 * between the runtime module and the installable manifest.
 */

export const DRIVER_KEY = "paperclip-podman";

export const manifest = Object.freeze({
  id: "paperclip.podman-environment",
  apiVersion: 1,
  // x-release-please-start-version
  version: "1.0.3",
  // x-release-please-end
  displayName: "Paperclip rootless Podman sandbox",
  description:
    "Paperclip environment plugin that runs each agent run in a digest-pinned rootless Podman container with a restricted profile.",
  author: "Paperclip Podman Environment Contributors",
  categories: ["workspace"],
  minimumHostVersion: "2026.1214.0",
  capabilities: ["environment.drivers.register", "events.subscribe"],
  entrypoints: {
    worker: "src/index.js"
  },
  instanceConfigSchema: {
    type: "object",
    properties: {},
    additionalProperties: false
  },
  environmentDrivers: [
    {
      driverKey: DRIVER_KEY,
      kind: "sandbox_provider",
      displayName: "Paperclip rootless Podman",
      description:
        "Per-run rootless Podman container. No host bind mounts, no network, no added capabilities, digest-pinned image.",
      supportsReusableLeases: false,
      sandboxCapabilities: {
        reusableLeases: false,
        nativeSyncIn: false,
        nativeSyncOut: false,
        persistentProcessSessions: false,
        independentControlCommands: false,
        incrementalSessionOutput: false,
        concurrentSyncOperations: false,
        duplexCommandStream: false,
        runnerWebSocketIngress: false
      },
      configSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["image", "runtimeDir", "cgroupRoot"],
        properties: {
          image: {
            type: "string",
            description:
              "Digest-pinned runtime image. Must equal the pinned runtime image exactly; the provider never pulls.",
            pattern: "^[^@\\s]+@sha256:[a-f0-9]{64}$"
          },
          runtimeDir: {
            type: "string",
            description: "Service runtime directory. Must be readable and writable by the service user.",
            default: "/run/paperclip"
          },
          cgroupRoot: {
            type: "string",
            description: "Delegated cgroup subtree for rootless Podman. Must contain cgroup.controllers.",
            examples: ["/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/paperclip.service"]
          },
          podmanBinary: {
            type: "string",
            description: "Absolute path to the Podman binary.",
            default: "/usr/bin/podman"
          },
          rootless: {
            type: "boolean",
            description: "Must remain true. The driver refuses a rootful engine.",
            default: true
          },
          networkMode: {
            type: "string",
            description:
              "Network profile selected by the operator, never by workload code. 'none' (default) has no route, DNS or proxy. 'restricted_egress' reaches only the allowlisting proxy on the per-attempt internal bridge.",
            enum: ["none", "restricted_egress"],
            default: "none"
          },
          restrictedEgress: {
            type: "object",
            description:
              "Required when networkMode is 'restricted_egress': reviewed restricted egress gate, bridge and proxy-token helpers plus the fixed sandbox subnet/gateway. Paths and commands are operator-owned.",
            additionalProperties: false,
            properties: {
              policyGatePath: { type: "string", description: "Absolute path to policy-gate.sh." },
              varsPath: { type: "string", description: "Absolute path to the root-owned vars.env." },
              proxyUser: { type: "string", description: "Proxy service account (paperclip-egress)." },
              proxyPort: { type: "integer", minimum: 1, maximum: 65535 },
              bridgeSubnet: { type: "string", description: "Reviewed IPv4 CIDR (/16../29) for the per-attempt bridge." },
              bridgeGateway: { type: "string", description: "IPv4 gateway inside bridgeSubnet; the proxy listen address." },
              bridgeOwner: {
                type: "string",
                description:
                  "helper: the adapter invokes the reviewed root-owned bridge helper to create/destroy the exact per-attempt bridge. adapter: rootless Podman network create/rm. external: the host provisions and removes the bridge; the adapter verifies only.",
                enum: ["helper", "adapter", "external"],
                default: "helper"
              },
              bridgeHelperPath: { type: "string", description: "Absolute path to the root-owned per-attempt bridge helper (bridgeOwner=helper)." },
              attachMode: {
                type: "string",
                description:
                  "How a restricted container reaches the per-attempt host bridge. 'netns' (supported on this host) has the root helper create a disposable namespace and veth on the bridge and starts the container with --network=host through the helper. 'bridge_name' attaches with --network <bridge> and is retained for tests only; rootless Podman cannot see a host-netns bridge by name.",
                enum: ["bridge_name", "netns"],
                default: "bridge_name"
              },
              netnsDir: { type: "string", description: "Directory that holds the named network namespaces (attachMode=netns).", default: "/run/netns" },
              tokenPython: { type: "string", default: "/usr/bin/python3" },
              tokenHelperPath: { type: "string", description: "Absolute path to register_token.py." },
              tokenTtlSeconds: { type: "integer", minimum: 30, maximum: 86400, default: 900 },
              noProxy: { type: "string", default: "127.0.0.1,localhost" },
              elevation: { type: "array", items: { type: "string" }, maxItems: 4, default: [] }
            }
          },
          cpuLimit: { type: "number", exclusiveMinimum: 0 },
          memoryLimitMb: { type: "integer", minimum: 128 },
          pidsLimit: { type: "integer", minimum: 16 },
          remoteCwd: {
            type: "string",
            description: "In-container workspace path.",
            default: "/workspace"
          },
          workspaceSizeMb: {
            type: "integer",
            minimum: 64,
            maximum: 65536,
            default: 4096
          },
          subuidUser: {
            type: "string",
            description: "Account whose /etc/subuid and /etc/subgid ranges rootless Podman uses."
          }
        }
      }
    }
  ]
});

export default manifest;
