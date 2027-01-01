/**
 * OpenCode provider/model reconciliation for the managed feature-on path.
 *
 * The provisioning role stages an MCP-only opencode.json for feature-off
 * installs (v1.1.4 behavior, preserved byte-for-byte). When the model-access
 * feature is enabled, the staged opencode.json also carries the exact
 * agentgateway provider facade, the bundled offline auth plugin and the
 * identity's authorized alias set with its default selection. Paperclip later
 * merges OPENCODE_CONFIG_CONTENT over that file, so this module validates the
 * staged layer and reconciles the Paperclip layer: selections may switch only
 * among the staged authorized aliases, while arbitrary providers, credentials,
 * wildcards, unregistered aliases and plugin overrides remain refused.
 */

export const AGENTGATEWAY_PROVIDER_ID = "agentgateway";
export const MODEL_PREFIX = `${AGENTGATEWAY_PROVIDER_ID}/`;
/** Exact managed alias format; the alias set is accepted from the staged document. */
export const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const BUNDLED_PLUGIN_PATH =
  "/opt/keycloak-mcp-helper/dist/plugin/opencode-agentgateway-auth.js";
export const STAGED_BRIDGE_CONFIG_PATH = "/run/paperclip/config/bridge.json";
/** Disable OpenCode 1.18.34 project .opencode config and plugin auto-discovery. */
export const PROJECT_CONFIG_DISABLE_ENV = "OPENCODE_DISABLE_PROJECT_CONFIG";
export const AUXILIARY_AGENT_NAMES = Object.freeze(["title", "summary", "compaction"]);
const REQUIRED_FALSE_PROVIDER_OPTIONS = Object.freeze(["timeout", "headerTimeout", "chunkTimeout"]);
export const OPENCODE_AUTH_PLACEHOLDER = Object.freeze({
  agentgateway: Object.freeze({ type: "api", key: "agentgateway-nonsecret-placeholder" })
});
export const OPENCODE_AUTH_CONTENT = JSON.stringify(OPENCODE_AUTH_PLACEHOLDER);

/** Provider credential environment names that must never enter a sandbox. */
const PROVIDER_SECRET_ENV_RE =
  /^(?:OPENAI|ANTHROPIC|MOONSHOT|DEEPSEEK|OPENROUTER|GOOGLE|GEMINI|MISTRAL|GROQ|AZURE_OPENAI|COHERE|XAI)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET)$/i;

export class OpencodeConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OpencodeConfigError";
    this.code = code;
  }
}

function invalid(message) {
  throw new OpencodeConfigError("agent_opencode_config_invalid", message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateMcp(doc) {
  const entry = doc?.mcp?.agentgateway;
  const command = entry?.command;
  const environment = entry?.environment;
  const valid =
    isPlainObject(entry) &&
    entry.type === "local" &&
    entry.enabled === true &&
    Array.isArray(command) &&
    command.every((part) => typeof part === "string") &&
    command.some((part) => part.endsWith("/keycloak-mcp-bridge.js")) &&
    isPlainObject(environment) &&
    typeof environment.KEYCLOAK_MCP_CONFIG === "string" &&
    environment.KEYCLOAK_MCP_CONFIG.length > 0;
  if (!valid) {
    invalid("staged opencode.json must enable the local agentgateway MCP bridge");
  }
  return structuredClone(entry);
}

function validateGatewayBaseUrl(value) {
  if (typeof value !== "string" || value.length === 0) {
    invalid("staged opencode.json agentgateway options.baseURL must be present");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid("staged opencode.json agentgateway options.baseURL is not a URL");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/v1") {
    invalid("staged opencode.json agentgateway options.baseURL must be the exact gateway /v1 root");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    invalid("staged opencode.json agentgateway options.baseURL must use https");
  }
  return url.toString();
}

function sanitizeProvider(raw) {
  if (!isPlainObject(raw)) {
    invalid("staged opencode.json must define only the agentgateway provider");
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== AGENTGATEWAY_PROVIDER_ID) {
    invalid("staged opencode.json must define only the agentgateway provider");
  }
  const provider = raw[AGENTGATEWAY_PROVIDER_ID];
  if (!isPlainObject(provider)) {
    invalid("staged opencode.json agentgateway provider must be an object");
  }
  for (const key of Object.keys(provider)) {
    if (!["npm", "name", "options", "models"].includes(key)) {
      invalid(`staged opencode.json agentgateway provider has unsupported field ${key}`);
    }
  }
  if (provider.npm !== "@ai-sdk/openai-compatible") {
    invalid("staged opencode.json agentgateway provider must use @ai-sdk/openai-compatible");
  }
  if (typeof provider.name !== "string" || provider.name.length === 0) {
    invalid("staged opencode.json agentgateway provider name is required");
  }
  if (!isPlainObject(provider.options)) {
    invalid("staged opencode.json agentgateway provider options must be an object");
  }
  for (const key of Object.keys(provider.options)) {
    if (key === "baseURL") continue;
    if (!REQUIRED_FALSE_PROVIDER_OPTIONS.includes(key)) {
      invalid(`staged opencode.json agentgateway provider option ${key} is not allowed`);
    }
  }
  for (const key of REQUIRED_FALSE_PROVIDER_OPTIONS) {
    if (provider.options[key] !== false) {
      invalid(`staged opencode.json agentgateway provider option ${key} must be false`);
    }
  }
  const baseURL = validateGatewayBaseUrl(provider.options.baseURL);
  if (!isPlainObject(provider.models)) {
    invalid("staged opencode.json agentgateway provider models must be an object");
  }
  const modelKeys = Object.keys(provider.models).sort();
  if (modelKeys.length === 0) {
    invalid("staged opencode.json must expose at least one exact managed alias");
  }
  const models = {};
  for (const alias of modelKeys) {
    if (!ALIAS_PATTERN.test(alias)) {
      invalid(`staged opencode.json model alias ${alias} must match the exact managed alias format`);
    }
    const model = provider.models[alias];
    if (!isPlainObject(model)) {
      invalid(`staged opencode.json model ${alias} must be an object`);
    }
    const extra = Object.keys(model).filter((key) => key !== "name");
    if (extra.length > 0) {
      invalid(`staged opencode.json model ${alias} has unsupported fields`);
    }
    if (typeof model.name !== "string" || model.name.length === 0) {
      invalid(`staged opencode.json model ${alias} name is required`);
    }
    models[alias] = { name: model.name };
  }
  return {
    npm: "@ai-sdk/openai-compatible",
    name: provider.name,
    options: {
      baseURL,
      timeout: false,
      headerTimeout: false,
      chunkTimeout: false
    },
    models
  };
}

function validatePluginList(raw) {
  if (!Array.isArray(raw) || raw.length !== 1) {
    invalid("staged opencode.json must load only the bundled offline Agentgateway auth plugin");
  }
  const entry = raw[0];
  if (!Array.isArray(entry) || entry.length !== 2) {
    invalid("staged opencode.json plugin entry must be [absolutePath, options]");
  }
  const [pluginPath, options] = entry;
  if (pluginPath !== BUNDLED_PLUGIN_PATH) {
    invalid("staged opencode.json plugin must be the bundled absolute-path auth plugin");
  }
  if (!isPlainObject(options) || Object.keys(options).length !== 1 ||
      options.configPath !== STAGED_BRIDGE_CONFIG_PATH) {
    invalid("staged opencode.json plugin must point at the staged bridge config only");
  }
  return [[pluginPath, { configPath: STAGED_BRIDGE_CONFIG_PATH }]];
}

function authorizedModelOf(value, aliases, context) {
  if (typeof value !== "string" || !value.startsWith(MODEL_PREFIX)) {
    invalid(`${context} must be agentgateway/<authorized-alias>`);
  }
  const alias = value.slice(MODEL_PREFIX.length);
  if (!aliases.includes(alias)) {
    invalid(`${context} must select an authorized staged managed alias`);
  }
  return value;
}

function selectedModelOf(doc, aliases) {
  const selectedModel = authorizedModelOf(doc.model, aliases, "staged opencode.json model");
  if (doc.small_model !== undefined) {
    authorizedModelOf(doc.small_model, aliases, "staged opencode.json small_model");
  }
  for (const groupKey of ["agent", "mode"]) {
    const group = doc[groupKey];
    if (group === undefined) continue;
    if (!isPlainObject(group)) {
      invalid(`staged opencode.json ${groupKey} must be an object`);
    }
    for (const [name, value] of Object.entries(group)) {
      if (!isPlainObject(value)) continue;
      if (value.model !== undefined) {
        authorizedModelOf(value.model, aliases, `staged opencode.json ${groupKey}.${name}.model`);
      }
    }
  }
  return selectedModel;
}

function validateAuxiliaryCallsDisabled(doc) {
  if (!isPlainObject(doc.agent)) {
    invalid("staged opencode.json must disable automatic auxiliary agents");
  }
  for (const name of AUXILIARY_AGENT_NAMES) {
    const entry = doc.agent[name];
    if (!isPlainObject(entry) || entry.disable !== true) {
      invalid(`staged opencode.json agent.${name}.disable must be true`);
    }
  }
  if (!isPlainObject(doc.compaction) || doc.compaction.auto !== false) {
    invalid("staged opencode.json compaction.auto must be false");
  }
}

/**
 * Validate a staged opencode.json and detect whether the LLM feature is on.
 * Feature-off documents are the v1.1.4 MCP-only shape and return featureOn:false
 * so the adapter preserves existing behavior exactly.
 */
export function inspectStagedOpencodeConfig(doc, options = {}) {
  if (!isPlainObject(doc)) invalid("staged opencode.json must be a JSON object");
  const mcp = validateMcp(doc);
  const stagingCaPath =
    options.stagingCaPath === "/run/paperclip/config/staging-ca-roots.pem"
      ? options.stagingCaPath
      : undefined;
  const featureMarkers = [
    doc.enabled_providers !== undefined,
    doc.provider !== undefined,
    doc.plugin !== undefined,
    typeof doc.model === "string" && doc.model.startsWith(`${AGENTGATEWAY_PROVIDER_ID}/`),
    typeof doc.small_model === "string" && doc.small_model.startsWith(`${AGENTGATEWAY_PROVIDER_ID}/`)
  ];
  if (!featureMarkers.some(Boolean)) {
    return { featureOn: false, mcp };
  }
  if (!Array.isArray(doc.enabled_providers) || doc.enabled_providers.length !== 1 ||
      doc.enabled_providers[0] !== AGENTGATEWAY_PROVIDER_ID) {
    invalid("staged opencode.json enabled_providers must be exactly [\"agentgateway\"]");
  }
  const provider = sanitizeProvider(doc.provider);
  const plugin = validatePluginList(doc.plugin);
  const aliases = Object.keys(provider.models).sort();
  const selectedModel = selectedModelOf(doc, aliases);
  validateAuxiliaryCallsDisabled(doc);
  return {
    featureOn: true,
    mcp,
    ...(stagingCaPath ? { stagingCaPath } : {}),
    aliases,
    selectedModel,
    provider: { [AGENTGATEWAY_PROVIDER_ID]: provider },
    plugin
  };
}

function reconcileAgentGroup(group, aliases, fallbackModel, context) {
  if (group === undefined) return undefined;
  if (!isPlainObject(group)) {
    throw new OpencodeConfigError(
      "agent_opencode_config_invalid",
      `${context} must be an object`
    );
  }
  const out = {};
  for (const [name, value] of Object.entries(group)) {
    if (!isPlainObject(value)) {
      out[name] = value;
      continue;
    }
    const copy = { ...value };
    copy.model = value.model === undefined
      ? fallbackModel
      : authorizedModelOf(value.model, aliases, `${context}.${name}.model`);
    delete copy.provider;
    delete copy.apiKey;
    delete copy.api_key;
    delete copy.headers;
    out[name] = copy;
  }
  return out;
}

/**
 * Reconcile the later-merged Paperclip OPENCODE_CONFIG_CONTENT layer (and the
 * per-exec env) with a feature-on staged config. Feature-off returns the env
 * unchanged. The staged alias set is the identity's authorized aliases: global
 * model, small_model, agent and legacy-mode selections may switch only among
 * those exact aliases (via OPENCODE_CONFIG_CONTENT, OPENCODE_MODEL or
 * agent/mode overrides), while unspecified selections keep the identity's
 * default staged selection. Unregistered aliases, arbitrary providers,
 * wildcards and plugin overrides fail closed; direct providers, credentials
 * and plugin overrides in saved content are removed/replaced; the reconciled
 * content is always emitted so a repository .opencode config cannot win;
 * OPENCODE_DISABLE_PROJECT_CONFIG stops OpenCode 1.18.34 from loading project
 * .opencode config/plugin auto-discovery at all.
 */
export function reconcileOpencodeExecEnv(env, inspection) {
  if (!inspection || inspection.featureOn !== true) {
    return env;
  }
  const input = env ?? {};
  const aliases = inspection.aliases;
  const identityDefault = inspection.selectedModel;
  const next = { ...input };

  for (const key of Object.keys(next)) {
    if (PROVIDER_SECRET_ENV_RE.test(key)) delete next[key];
  }

  if (inspection.stagingCaPath) {
    next.NODE_EXTRA_CA_CERTS = inspection.stagingCaPath;
  }
  next[PROJECT_CONFIG_DISABLE_ENV] = "1";

  const envSelection = input.OPENCODE_MODEL === undefined || input.OPENCODE_MODEL === null || input.OPENCODE_MODEL === ""
    ? undefined
    : authorizedModelOf(input.OPENCODE_MODEL, aliases, "OPENCODE_MODEL");

  const rawContent = input.OPENCODE_CONFIG_CONTENT;
  let content = {};
  if (rawContent !== undefined && rawContent !== null && rawContent !== "") {
    if (typeof rawContent !== "string") {
      throw new OpencodeConfigError(
        "agent_opencode_config_invalid",
        "OPENCODE_CONFIG_CONTENT must be a JSON string"
      );
    }
    try {
      content = JSON.parse(rawContent);
    } catch {
      throw new OpencodeConfigError(
        "agent_opencode_config_invalid",
        "OPENCODE_CONFIG_CONTENT is not valid JSON"
      );
    }
    if (!isPlainObject(content)) {
      throw new OpencodeConfigError(
        "agent_opencode_config_invalid",
        "OPENCODE_CONFIG_CONTENT must be a JSON object"
      );
    }
  }

  const contentSelection = content.model === undefined
    ? undefined
    : authorizedModelOf(content.model, aliases, "OPENCODE_CONFIG_CONTENT model");
  const selectedModel = contentSelection ?? envSelection ?? identityDefault;
  const smallModel = content.small_model === undefined
    ? selectedModel
    : authorizedModelOf(content.small_model, aliases, "OPENCODE_CONFIG_CONTENT small_model");

  next.OPENCODE_AUTH_CONTENT = OPENCODE_AUTH_CONTENT;
  next.OPENCODE_MODEL = selectedModel;

  const reconciled = { ...content };
  for (const key of ["apiKey", "api_key", "token", "secret", "baseURL", "apiBase"]) {
    delete reconciled[key];
  }
  reconciled.enabled_providers = [AGENTGATEWAY_PROVIDER_ID];
  reconciled.provider = structuredClone(inspection.provider);
  reconciled.plugin = structuredClone(inspection.plugin);
  reconciled.model = selectedModel;
  reconciled.small_model = smallModel;
  let agent = reconcileAgentGroup(content.agent, aliases, selectedModel, "OPENCODE_CONFIG_CONTENT agent") ?? {};
  for (const name of AUXILIARY_AGENT_NAMES) {
    const existing = isPlainObject(agent[name]) ? agent[name] : {};
    agent[name] = { ...existing, disable: true };
  }
  reconciled.agent = agent;
  if (content.mode !== undefined) {
    reconciled.mode = reconcileAgentGroup(content.mode, aliases, selectedModel, "OPENCODE_CONFIG_CONTENT mode");
  }
  const compaction = content.compaction === undefined ? {} : content.compaction;
  if (!isPlainObject(compaction)) {
    throw new OpencodeConfigError(
      "agent_opencode_config_invalid",
      "OPENCODE_CONFIG_CONTENT compaction config must be an object"
    );
  }
  reconciled.compaction = { ...compaction, auto: false };
  const mcp = content.mcp === undefined ? {} : content.mcp;
  if (!isPlainObject(mcp)) {
    throw new OpencodeConfigError(
      "agent_opencode_config_invalid",
      "OPENCODE_CONFIG_CONTENT mcp config must be an object"
    );
  }
  reconciled.mcp = {
    ...mcp,
    agentgateway: structuredClone(inspection.mcp)
  };
  next.OPENCODE_CONFIG_CONTENT = JSON.stringify(reconciled);
  return next;
}
