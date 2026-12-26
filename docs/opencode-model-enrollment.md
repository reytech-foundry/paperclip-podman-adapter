# OpenCode model enrollment (feature-on adapter contract)

Task 4 consumes the verified helper plugin and the provisioning model-routing
contract. The feature is opt-in and disabled by default. With no LLM settings,
staged configuration and exec environment behavior are identical to v1.1.4.

## Bundled helper plugin

The runtime image installs the verified `keycloak-mcp-helper` release tarball
only at `/opt/keycloak-mcp-helper/`. The tarball must contain both
`dist/bin/keycloak-mcp-bridge.js` and the bundled offline auth plugin
`dist/plugin/opencode-agentgateway-auth.js`. `image/build.sh` fails before a
build when either entrypoint is missing, and the Containerfile verifies that
the plugin imports offline and exports its server hook. No runtime npm or
plugin download is performed, and no helper source is vendored in this repo.

The image pin and helper pin are updated by the existing verified private
helper-sync promotion flow after the helper candidate is published through the
reviewed release controls. This task does not publish a release or move a
helper version pin without its verified tarball checksum and provenance.

## Configuration precedence

OpenCode loads two configuration layers for a managed session:

1. **Staged `OPENCODE_CONFIG`**: the adapter sets `OPENCODE_CONFIG` to the
   per-agent `/run/paperclip/config/opencode.json` staged by provisioning.
2. **Later-merged `OPENCODE_CONFIG_CONTENT`**: Paperclip supplies this in the
   per-exec environment and OpenCode merges it after the staged file.

The adapter validates the staged file at lease acquisition before creating a
container and reconciles the later-merged layer at every `onEnvironmentExecute`.
Both layers enforce:

- `enabled_providers: ["agentgateway"]` and only the `agentgateway` provider
  facade using `@ai-sdk/openai-compatible` with an exact `https` gateway
  `<origin>/v1` base URL and only the `architect` and `default` models.
- The staged plugin entry must be exactly
  `["/opt/keycloak-mcp-helper/dist/plugin/opencode-agentgateway-auth.js",
  {"configPath": "/run/paperclip/config/bridge.json"}]`; any other plugin or
  override is refused/replaced.
- Global `model`, `small_model`, every `agent` entry model, every legacy `mode`
  entry model, and saved Paperclip model selections all resolve to the
  identity's selected managed alias (`agentgateway/architect` or
  `agentgateway/default`).
- Direct provider definitions, provider credentials, arbitrary model IDs,
  agent/mode `provider` overrides and plugin overrides in
  `OPENCODE_CONFIG_CONTENT` are removed, not merged. Unrelated settings such
  as theme, keybinds and other MCP servers are preserved, and the staged local
  `agentgateway` MCP bridge entry cannot be replaced by saved configuration.
- When the per-agent staged config tree contains `staging-ca-roots.pem`, the
  adapter sets `NODE_EXTRA_CA_CERTS=/run/paperclip/config/staging-ca-roots.pem`
  for the provider process so the native fetch trusts the staging gateway CA;
  no TLS verification is disabled.
- `OPENCODE_AUTH_CONTENT` is set to the documented non-secret placeholder
  `{"agentgateway":{"type":"api","key":"agentgateway-nonsecret-placeholder"}}`
  so OpenCode invokes the plugin `auth.loader`; no real provider key or
  Keycloak token is stored in OpenCode auth storage.
- Known direct provider key environment variables (`OPENAI_API_KEY`,
  `DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`, etc.) are stripped from the sandbox
  exec environment; provider credentials exist only in the gateway service.

A malformed staged config or malformed `OPENCODE_CONFIG_CONTENT` fails closed
with `agent_opencode_config_invalid` before a container is created or before
the command runs. The error contains no config body or secret value.

## Feature-off behavior

A staged `opencode.json` with only the MCP `agentgateway` entry has no
provider facade marker. The adapter treats it as feature-off: it keeps the
existing MCP validation, sets `OPENCODE_CONFIG`, and passes
`OPENCODE_CONFIG_CONTENT` and the rest of the exec environment through
unchanged. No auth placeholder is added and no saved provider config is
rewritten.

## Restricted egress and CA trust

The provider process reaches only the exact Agentgateway origin through the
existing `restricted_egress` allowlist, which already permits the gateway
host/port. The helper plugin refuses redirects and any other origin/path before
disclosing a bearer, and preserves CA trust through `NODE_EXTRA_CA_CERTS` set by
the staged OpenCode MCP environment. Sandboxes in `networkMode: none` have no
route and fail closed rather than bypassing the gateway. Provider keys are
never mounted: the per-agent read-only config bind contains only
`bridge.json`, `opencode.json`, realm JWKS, public CA and MCP configuration;
only the agent's own mode-`0600` private key is in its secrets bind.

## New-agent defaults and migration

Provisioning owns feature-on new-agent model defaults (`agentgateway/default`,
except enrolled architects `agentgateway/architect`), the explicit
disposable-test migration map and prior-selection backup. The adapter does not
batch-update saved agents or the current server; it only enforces the
reconciled runtime configuration for each managed execution.

## Tests

Host-free adapter tests cover staged-config validation, feature-off
pass-through, `OPENCODE_CONFIG_CONTENT` precedence/sanitization for global,
small, agent, legacy-mode and saved model selections, MCP preservation,
provider-credential stripping, offline image plugin checks and the managed
execute path:

```sh
PAPERCLIP_PACKAGES_ROOT=<node_modules with @paperclipai/plugin-sdk> \
  node --import ./test/support/register-sdk.mjs --test test/*.test.ts
node --test image/offline.test.mjs
bash image/build.sh --verify
```
