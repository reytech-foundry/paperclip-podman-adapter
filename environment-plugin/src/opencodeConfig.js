/**
 * OpenCode provider/model reconciliation for the managed feature-on path.
 *
 * The provisioning role stages an MCP-only opencode.json for feature-off
 * installs (v1.1.4 behavior, preserved byte-for-byte). When the model-access
 * feature is enabled, the staged opencode.json also carries the exact
 * agentgateway provider facade, the bundled offline auth plugin and a selected
 * alias. Paperclip later merges OPENCODE_CONFIG_CONTENT over that file, so this
 * module validates the staged layer and reconciles the Paperclip layer without
 * allowing a saved direct provider, model, credential or plugin override to
 * bypass Agentgateway.
 */

export const AGENTGATEWAY_PROVIDER_ID = "agentgateway";
export const MANAGED_ALIASES = Object.freeze(["architect", "default"]);
export const MANAGED_MODELS = Object.freeze(
  MANAGED_ALIASES.map((alias) => `${AGENTGATEWAY_PROVIDER_ID}/${alias}`)
);
export const BUNDLED_PLUGIN_PATH =
  "/opt/keycloak-mcp-helper/dist/plugin/opencode-agentgateway-auth.js";
export const STAGED_BRIDGE_CONFIG_PATH = "/run/paperclip/config/bridge.json";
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
    if (key !== "baseURL") {
      invalid(`staged opencode.json agentgateway provider option ${key} is not allowed`);
    }
  }
  const baseURL = validateGatewayBaseUrl(provider.options.baseURL);
  if (!isPlainObject(provider.models)) {
    invalid("staged opencode.json agentgateway provider models must be an object");
  }
  const modelKeys = Object.keys(provider.models).sort();
  if (modelKeys.length !== MANAGED_ALIASES.length ||
      modelKeys.some((alias, index) => alias !== [...MANAGED_ALIASES].sort()[index])) {
    invalid("staged opencode.json must expose exactly the managed aliases architect and default");
  }
  const models = {};
  for (const alias of MANAGED_ALIASES) {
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
    options: { baseURL },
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

function selectedModelOf(doc) {
  if (typeof doc.model !== "string" || !MANAGED_MODELS.includes(doc.model)) {
    invalid("staged opencode.json model must be agentgateway/architect or agentgateway/default");
  }
  if (doc.small_model !== undefined && doc.small_model !== doc.model) {
    invalid("staged opencode.json small_model must match the selected managed model");
  }
  for (const groupKey of ["agent", "mode"]) {
    const group = doc[groupKey];
    if (group === undefined) continue;
    if (!isPlainObject(group)) {
      invalid(`staged opencode.json ${groupKey} must be an object`);
    }
    for (const [name, value] of Object.entries(group)) {
      if (!isPlainObject(value)) continue;
      if (value.model !== undefined && value.model !== doc.model) {
        invalid(`staged opencode.json ${groupKey}.${name}.model must match the selected managed model`);
      }
    }
  }
  return doc.model;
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
  const selectedModel = selectedModelOf(doc);
  return {
    featureOn: true,
    mcp,
    ...(stagingCaPath ? { stagingCaPath } : {}),
    selectedModel,
    provider: { [AGENTGATEWAY_PROVIDER_ID]: provider },
    plugin
  };
}

function reconcileAgentGroup(group, selectedModel) {
  if (group === undefined) return undefined;
  if (!isPlainObject(group)) {
    throw new OpencodeConfigError(
      "agent_opencode_config_invalid",
      "OPENCODE_CONFIG_CONTENT agent/mode config must be an object"
    );
  }
  const out = {};
  for (const [name, value] of Object.entries(group)) {
    if (!isPlainObject(value)) {
      out[name] = value;
      continue;
    }
    const copy = { ...value, model: selectedModel };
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
 * unchanged. Saved direct providers, credentials, arbitrary models, agent/mode
 * overrides and plugin overrides cannot bypass the gateway facade.
 */
export function reconcileOpencodeExecEnv(env, inspection) {
  if (!inspection || inspection.featureOn !== true) {
    return env;
  }
  const input = env ?? {};
  const selectedModel = inspection.selectedModel;
  const next = { ...input };

  for (const key of Object.keys(next)) {
    if (PROVIDER_SECRET_ENV_RE.test(key)) delete next[key];
  }
  next.OPENCODE_AUTH_CONTENT = OPENCODE_AUTH_CONTENT;
  next.OPENCODE_MODEL = selectedModel;
  if (inspection.stagingCaPath) {
    next.NODE_EXTRA_CA_CERTS = inspection.stagingCaPath;
  }

  const rawContent = input.OPENCODE_CONFIG_CONTENT;
  if (rawContent === undefined || rawContent === null || rawContent === "") {
    return next;
  }
  if (typeof rawContent !== "string") {
    throw new OpencodeConfigError(
      "agent_opencode_config_invalid",
      "OPENCODE_CONFIG_CONTENT must be a JSON string"
    );
  }
  let content;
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

  const reconciled = { ...content };
  for (const key of ["apiKey", "api_key", "token", "secret", "baseURL", "apiBase"]) {
    delete reconciled[key];
  }
  reconciled.enabled_providers = [AGENTGATEWAY_PROVIDER_ID];
  reconciled.provider = structuredClone(inspection.provider);
  reconciled.plugin = structuredClone(inspection.plugin);
  reconciled.model = selectedModel;
  reconciled.small_model = selectedModel;
  if (reconciled.agent !== undefined) {
    reconciled.agent = reconcileAgentGroup(reconciled.agent, selectedModel);
  }
  if (reconciled.mode !== undefined) {
    reconciled.mode = reconcileAgentGroup(reconciled.mode, selectedModel);
  }
  if (reconciled.mcp !== undefined) {
    if (!isPlainObject(reconciled.mcp)) {
      throw new OpencodeConfigError(
        "agent_opencode_config_invalid",
        "OPENCODE_CONFIG_CONTENT mcp config must be an object"
      );
    }
    reconciled.mcp = {
      ...reconciled.mcp,
      agentgateway: structuredClone(inspection.mcp)
    };
  }
  next.OPENCODE_CONFIG_CONTENT = JSON.stringify(reconciled);
  return next;
}
