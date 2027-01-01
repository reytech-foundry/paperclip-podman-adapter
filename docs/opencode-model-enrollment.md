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

OpenCode 1.18.34 loads global config, then `OPENCODE_CONFIG`, then project
`opencode.json(c)` and project `.opencode` directories (including plugin
auto-discovery), then `OPENCODE_CONFIG_CONTENT`. A managed feature-on session
uses two explicit layers and closes the project layer:

1. **Staged `OPENCODE_CONFIG`**: the adapter sets `OPENCODE_CONFIG` to the
   per-agent `/run/paperclip/config/opencode.json` staged by provisioning.
2. **Later-merged `OPENCODE_CONFIG_CONTENT`**: the adapter always emits a
   reconciled document in the per-exec environment, even when Paperclip
   supplied none or an empty value. OpenCode merges it after the staged file,
   so it wins over any remaining earlier layer.
3. **Project config disabled**: for feature-on sessions the adapter sets
   `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so OpenCode does not load project
   `opencode.json(c)` files or project `.opencode` directories and does not
   auto-discover `.opencode/plugin(s)`. Replacing `plugin` inside
   `OPENCODE_CONFIG_CONTENT` alone would not remove project-discovered plugins
   because OpenCode concatenates plugin arrays.

The adapter validates the staged file at lease acquisition before creating a
container and reconciles the later-merged layer at every `onEnvironmentExecute`.
Both layers enforce:

- `enabled_providers: ["agentgateway"]` and only the `agentgateway` provider
  facade using `@ai-sdk/openai-compatible` with an exact `https` gateway
  `<origin>/v1` base URL. The facade's model keys must be exact managed alias
  names (initially `architect` and `default`; a documented extension such as
  `reviewer` is accepted from the staged document without an adapter code
  change). No wildcard, extra provider option, model field, credential or
  non-false timeout setting is accepted.
- The staged plugin entry must be exactly
  `["/opt/keycloak-mcp-helper/dist/plugin/opencode-agentgateway-auth.js",
  {"configPath": "/run/paperclip/config/bridge.json"}]`; any other plugin or
  override is refused/replaced.
- The staged facade model keys are the identity's authorized alias set. The
  staged `model` is the identity's default selection. Global `model`,
  `small_model`, every `agent` entry model, every legacy `mode` entry model and
  saved Paperclip model selections (`OPENCODE_MODEL`) may select any authorized
  alias in that staged set; an unspecified selection keeps the identity default
  (or the resolved global selection for nested agent/mode entries). Every
  selection outside the staged authorized set, including arbitrary providers,
  wildcards and unregistered aliases, fails closed with
  `agent_opencode_config_invalid` before the command runs.
- Automatic auxiliary calls are disabled in the staged document and forced in
  every reconciled document: `agent.title.disable: true`,
  `agent.summary.disable: true`, `agent.compaction.disable: true` and
  `compaction.auto: false`. Saved content cannot re-enable them. OpenCode
  1.18.34 uses `maxRetries: input.retries ?? 0` for primary calls and only sets
  `retries: 2` on the title path, so disabling these agents removes the
  auxiliary retry path; staged provider options also set `timeout: false`,
  `headerTimeout: false` and `chunkTimeout: false` to mirror the helper's
  bounded fetch.
- Direct provider definitions, provider credentials, arbitrary model IDs,
  agent/mode `provider` overrides and plugin overrides in
  `OPENCODE_CONFIG_CONTENT` are removed, not merged. Unrelated settings such
  as theme, keybinds and other MCP servers are preserved, while the staged
  local `agentgateway` MCP bridge entry cannot be replaced by saved
  configuration.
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

## Per-task and per-agent alias switching

The staged `OPENCODE_CONFIG` is the authorization boundary: provisioning stages
only the identity's authorized aliases as `provider.agentgateway.models` keys
and selects the identity default in `model`/`small_model`. No adapter code or
flag lists aliases; adding an exact alias in inventory and rendering the staged
document is sufficient.

The supported switch path is configuration-driven per execution:

1. **Saved per-agent/default selection:** Paperclip may supply
   `OPENCODE_MODEL=agentgateway/<alias>` (and/or top-level `model` in
   `OPENCODE_CONFIG_CONTENT`) for the agent's saved model selection.
2. **Per-task or per-agent override:** the later-merged
   `OPENCODE_CONFIG_CONTENT` may set top-level `model`/`small_model`, an
   `agent.<name>.model`, or a legacy `mode.<name>.model` to
   `agentgateway/<alias>`.
3. **Resolution:** an explicit valid `OPENCODE_CONFIG_CONTENT` top-level model
   wins over `OPENCODE_MODEL`, which wins over the identity's staged default.
   Unspecified nested agent/mode models use the resolved global selection; an
   explicit `small_model` is honored only when it names an authorized alias.
   The adapter emits the resolved selection as `OPENCODE_MODEL`, `model`,
   `small_model` and the nested overrides.

Every selection is checked against the staged alias set on every execute. An
alias absent from the staged set (for example an extra alias for an identity
staged with only `default`), an arbitrary provider prefix, a wildcard or a
malformed model selection is refused with `agent_opencode_config_invalid` and
the command is not executed. Direct provider definitions, credentials and
agent/mode `provider`, `apiKey`/`api_key`/`headers` fields in saved content are
removed and the plugin entry is replaced with the staged one; the staged layer
continues to reject those fields outright.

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

Host-free adapter tests cover staged-config validation (including invented
extension aliases), feature-off pass-through, always-emitted
`OPENCODE_CONFIG_CONTENT` when absent/empty, project-config disabling,
auxiliary-call disabling, authorized alias switching via global, small,
agent, legacy-mode and saved selections, rejection of unregistered aliases,
arbitrary providers and wildcards for identities staged with only the default
alias, MCP preservation, provider-credential stripping, offline image plugin
checks and the managed execute allow/deny paths:

```sh
PAPERCLIP_PACKAGES_ROOT=<node_modules with @paperclipai/plugin-sdk> \
  node --import ./test/support/register-sdk.mjs --test test/*.test.ts
node --test image/offline.test.mjs
bash image/build.sh --verify
```
