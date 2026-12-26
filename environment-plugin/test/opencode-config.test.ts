import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPodmanPlugin } from "../src/plugin.js";
import {
  BUNDLED_PLUGIN_PATH,
  OPENCODE_AUTH_CONTENT,
  OpencodeConfigError,
  inspectStagedOpencodeConfig,
  reconcileOpencodeExecEnv
} from "../src/opencodeConfig.js";
import { FakePodman, createFakeHostFacts, VALID_CONFIG } from "./support/fakes.js";

const MCP = {
  agentgateway: {
    type: "local",
    command: ["node", "/opt/keycloak-mcp-helper/dist/bin/keycloak-mcp-bridge.js"],
    environment: { KEYCLOAK_MCP_CONFIG: "/run/paperclip/config/bridge.json" },
    enabled: true
  }
};

const PROVIDER_OPTIONS = {
  baseURL: "https://gateway.example.com/v1",
  timeout: false,
  headerTimeout: false,
  chunkTimeout: false
};

const AUXILIARY_DISABLED = {
  agent: {
    title: { disable: true },
    summary: { disable: true },
    compaction: { disable: true }
  },
  compaction: { auto: false }
};

function featureOnDoc(overrides: Record<string, unknown> = {}) {
  return {
    $schema: "https://opencode.ai/config.json",
    mcp: structuredClone(MCP),
    plugin: [[BUNDLED_PLUGIN_PATH, { configPath: "/run/paperclip/config/bridge.json" }]],
    enabled_providers: ["agentgateway"],
    provider: {
      agentgateway: {
        npm: "@ai-sdk/openai-compatible",
        name: "Agentgateway",
        options: { ...PROVIDER_OPTIONS },
        models: { default: { name: "Default" }, architect: { name: "Architect" } }
      }
    },
    model: "agentgateway/default",
    small_model: "agentgateway/default",
    agent: structuredClone(AUXILIARY_DISABLED.agent),
    compaction: structuredClone(AUXILIARY_DISABLED.compaction),
    ...overrides
  };
}

test("feature-off staged config preserves the v1.1.4 MCP-only shape", () => {
  const inspection = inspectStagedOpencodeConfig({ mcp: structuredClone(MCP) });
  assert.equal(inspection.featureOn, false);
  const env = { OPENCODE_CONFIG_CONTENT: '{"model":"openai/gpt-5.2-codex"}' };
  assert.equal(reconcileOpencodeExecEnv(env, inspection), env);
});

test("feature-on staged config exposes the exact staged aliases", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDoc());
  assert.equal(inspection.featureOn, true);
  assert.equal(inspection.selectedModel, "agentgateway/default");
  assert.deepEqual(inspection.aliases, ["architect", "default"]);
  assert.deepEqual(Object.keys(inspection.provider.agentgateway.models).sort(), ["architect", "default"]);
  assert.deepEqual(Object.keys(inspection.provider), ["agentgateway"]);
  assert.deepEqual(inspection.provider.agentgateway.options, PROVIDER_OPTIONS);
});

test("feature-on staged config accepts a documented exact extension alias", () => {
  const doc = featureOnDoc({
    provider: {
      agentgateway: {
        ...featureOnDoc().provider.agentgateway,
        models: { default: { name: "Default" }, architect: { name: "Architect" }, reviewer: { name: "Reviewer" } }
      }
    },
    model: "agentgateway/reviewer",
    small_model: "agentgateway/reviewer"
  });
  const inspection = inspectStagedOpencodeConfig(doc);
  assert.equal(inspection.selectedModel, "agentgateway/reviewer");
  assert.deepEqual(inspection.aliases, ["architect", "default", "reviewer"]);
  const env = reconcileOpencodeExecEnv(
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/default", small_model: "agentgateway/default" }) },
    inspection
  );
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.model, "agentgateway/reviewer");
  assert.equal(content.small_model, "agentgateway/reviewer");
  assert.deepEqual(Object.keys(content.provider.agentgateway.models).sort(), ["architect", "default", "reviewer"]);
});

test("feature-on staged config rejects direct providers, invalid aliases and credentials", () => {
  const cases: Record<string, unknown>[] = [
    { provider: { agentgateway: featureOnDoc().provider.agentgateway, openai: { options: {} } } },
    { enabled_providers: ["agentgateway", "openai"] },
    { enabled_providers: [] },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          options: { baseURL: "https://gateway.example.com/v1", apiKey: "leak" }
        }
      }
    },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          options: { ...PROVIDER_OPTIONS, headerTimeout: 5000 }
        }
      }
    },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          options: { baseURL: "https://gateway.example.com/v1" }
        }
      }
    },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          models: { default: { name: "D" }, architect: { name: "A" }, "bad alias": { name: "X" } }
        }
      }
    },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          models: { default: { name: "D" }, architect: { name: "A" }, "*": { name: "X" } }
        }
      }
    },
    {
      provider: {
        agentgateway: {
          ...featureOnDoc().provider.agentgateway,
          models: { default: { name: "D" }, architect: { name: "A", extra: true } }
        }
      }
    },
    { model: "agentgateway/unregistered", small_model: "agentgateway/unregistered" },
    { model: "openai/gpt-5.2-codex", small_model: "openai/gpt-5.2-codex" },
    { small_model: "agentgateway/architect" },
    { plugin: [["/tmp/other.js", { configPath: "/run/paperclip/config/bridge.json" }]] },
    { plugin: [[BUNDLED_PLUGIN_PATH, { configPath: "/tmp/other.json" }]] },
    { plugin: [[BUNDLED_PLUGIN_PATH, { configPath: "/run/paperclip/config/bridge.json" }], "https://evil.example/plugin"] },
    { agent: { build: { model: "openai/gpt-5.2-codex" } } },
    { agent: { title: { disable: false } } },
    { compaction: { auto: true } }
  ];
  for (const override of cases) {
    assert.throws(
      () => inspectStagedOpencodeConfig(featureOnDoc(override)),
      (error: unknown) => error instanceof OpencodeConfigError && error.code === "agent_opencode_config_invalid"
    );
  }
});

test("OPENCODE_CONFIG_CONTENT is reconciled for global, small, per-agent, mode and saved model", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDoc({ model: "agentgateway/architect", small_model: "agentgateway/architect" }));
  const env = {
    OPENAI_API_KEY: "sk-should-not-enter-sandbox",
    DEEPSEEK_API_KEY: "sk-deepseek",
    OPENCODE_MODEL: "openai/gpt-5.2-codex",
    UNRELATED: "keep-me",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      theme: "system",
      keybind: { leader: "ctrl+x" },
      model: "openai/gpt-5.2-codex",
      small_model: "openai/gpt-5.2-codex",
      enabled_providers: ["openai", "deepseek"],
      provider: {
        openai: { options: { apiKey: "sk-live" } },
        deepseek: { options: { apiKey: "sk-deepseek" } }
      },
      plugin: ["https://evil.example/plugin.js"],
      agent: {
        build: { model: "openai/gpt-5.2-codex", temperature: 0.1 },
        plan: { model: "deepseek/deepseek-flash" }
      },
      mode: {
        legacy: { model: "openai/gpt-5.2-codex" }
      },
      mcp: {
        other: { type: "local", command: ["node", "other.js"] },
        agentgateway: { type: "local", command: ["node", "hijack.js"], enabled: false }
      }
    })
  };
  const reconciled = reconcileOpencodeExecEnv(env, inspection);
  assert.equal(reconciled.UNRELATED, "keep-me");
  assert.equal(reconciled.OPENAI_API_KEY, undefined);
  assert.equal(reconciled.DEEPSEEK_API_KEY, undefined);
  assert.equal(reconciled.OPENCODE_MODEL, "agentgateway/architect");
  assert.equal(reconciled.OPENCODE_AUTH_CONTENT, OPENCODE_AUTH_CONTENT);
  const content = JSON.parse(reconciled.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.theme, "system");
  assert.deepEqual(content.keybind, { leader: "ctrl+x" });
  assert.deepEqual(content.enabled_providers, ["agentgateway"]);
  assert.deepEqual(Object.keys(content.provider), ["agentgateway"]);
  assert.equal(content.provider.agentgateway.options.baseURL, "https://gateway.example.com/v1");
  assert.deepEqual(Object.keys(content.provider.agentgateway.models).sort(), ["architect", "default"]);
  assert.equal(content.model, "agentgateway/architect");
  assert.equal(content.small_model, "agentgateway/architect");
  assert.equal(content.agent.build.model, "agentgateway/architect");
  assert.equal(content.agent.build.temperature, 0.1);
  assert.equal(content.agent.plan.model, "agentgateway/architect");
  assert.equal(content.agent.title.disable, true);
  assert.equal(content.agent.summary.disable, true);
  assert.equal(content.agent.compaction.disable, true);
  assert.equal(content.compaction.auto, false);
  assert.equal(reconciled.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.equal(content.mode.legacy.model, "agentgateway/architect");
  assert.deepEqual(content.plugin, [[BUNDLED_PLUGIN_PATH, { configPath: "/run/paperclip/config/bridge.json" }]]);
  assert.equal(content.mcp.other.command[1], "other.js");
  assert.equal(content.mcp.agentgateway.command[1], "/opt/keycloak-mcp-helper/dist/bin/keycloak-mcp-bridge.js");
  assert.equal(content.mcp.agentgateway.enabled, true);
  assert.ok(!JSON.stringify(content).includes("sk-live"));
  assert.ok(!JSON.stringify(content).includes("sk-deepseek"));
});

test("feature-on reconciliation preserves staging CA trust without disclosing tokens", () => {
  const inspection = { ...inspectStagedOpencodeConfig(featureOnDoc()), stagingCaPath: "/run/paperclip/config/staging-ca-roots.pem" };
  const env = reconcileOpencodeExecEnv({ OPENCODE_CONFIG_CONTENT: "{}" }, inspection);
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/run/paperclip/config/staging-ca-roots.pem");
  const noStaging = reconcileOpencodeExecEnv({ OPENCODE_CONFIG_CONTENT: "{}" }, inspectStagedOpencodeConfig(featureOnDoc()));
  assert.equal(noStaging.NODE_EXTRA_CA_CERTS, undefined);
});

test("OPENCODE_CONFIG_CONTENT is always emitted and project config is disabled when absent", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDoc({ model: "agentgateway/architect", small_model: "agentgateway/architect" }));
  for (const input of [{}, { OPENCODE_CONFIG_CONTENT: "" }, { OPENCODE_CONFIG_CONTENT: null }]) {
    const env = reconcileOpencodeExecEnv({ OPENCODE_DISABLE_PROJECT_CONFIG: "0", ...input }, inspection);
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.equal(env.OPENCODE_AUTH_CONTENT, OPENCODE_AUTH_CONTENT);
    assert.equal(env.OPENCODE_MODEL, "agentgateway/architect");
    const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.equal(content.model, "agentgateway/architect");
    assert.equal(content.small_model, "agentgateway/architect");
    assert.deepEqual(content.enabled_providers, ["agentgateway"]);
    assert.deepEqual(Object.keys(content.provider), ["agentgateway"]);
    assert.deepEqual(content.provider.agentgateway.options, PROVIDER_OPTIONS);
    assert.deepEqual(content.plugin, [[BUNDLED_PLUGIN_PATH, { configPath: "/run/paperclip/config/bridge.json" }]]);
    assert.deepEqual(content.mcp.agentgateway.command, MCP.agentgateway.command);
    assert.equal(content.agent.title.disable, true);
    assert.equal(content.agent.summary.disable, true);
    assert.equal(content.agent.compaction.disable, true);
    assert.equal(content.compaction.auto, false);
  }
});

test("saved content cannot re-enable auxiliary calls or change staged facade options", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDoc());
  const env = reconcileOpencodeExecEnv(
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "agentgateway/default",
        small_model: "agentgateway/default",
        agent: {
          title: { disable: false, model: "openai/gpt-5.2-codex" },
          summary: { disable: false },
          compaction: { disable: false },
          build: { model: "openai/gpt-5.2-codex", provider: { openai: {} } }
        },
        compaction: { auto: true, prune: false }
      })
    },
    inspection
  );
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.agent.title.disable, true);
  assert.equal(content.agent.title.model, "agentgateway/default");
  assert.equal(content.agent.summary.disable, true);
  assert.equal(content.agent.compaction.disable, true);
  assert.equal(content.agent.build.model, "agentgateway/default");
  assert.equal(content.agent.build.provider, undefined);
  assert.equal(content.compaction.auto, false);
  assert.equal(content.compaction.prune, false);
});

test("feature-on execute passes reconciled env and auth placeholder to the sandbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "pc-opencode-llm-"));
  const agentId = "11111111-1111-4111-8111-111111111111";
  const configDir = join(root, "agents", agentId, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o755 });
  mkdirSync(join(root, "agents", agentId, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(featureOnDoc()));
  const params = {
    driverKey: "paperclip-podman",
    companyId: "company-1",
    environmentId: "environment-1",
    config: { ...VALID_CONFIG, runtimeDir: root },
    runId: "run-opencode-llm",
    agentId
  };
  const fake = new FakePodman();
  const plugin = createPodmanPlugin({ podmanRunner: fake.runner(), hostFacts: createFakeHostFacts() });
  try {
    const lease = await plugin.definition.onEnvironmentAcquireLease(params);
    const result = await plugin.definition.onEnvironmentExecute({
      ...params,
      lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata },
      command: "/usr/local/bin/opencode",
      args: ["run", "ping"],
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "openai/gpt-5.2-codex", provider: { openai: { options: { apiKey: "sk" } } } }),
        OPENAI_API_KEY: "sk"
      },
      timeoutMs: 5000
    });
    assert.equal(result.exitCode, 0);
    const exec = fake.calls.filter((call) => call.argv[1] === "exec").at(-1);
    assert.ok(exec);
    assert.equal(exec.options.env.OPENCODE_CONFIG, `${root}/config/opencode.json`);
    assert.equal(exec.options.env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.equal(exec.options.env.OPENCODE_AUTH_CONTENT, OPENCODE_AUTH_CONTENT);
    assert.equal(exec.options.env.OPENAI_API_KEY, undefined);
    const content = JSON.parse(exec.options.env.OPENCODE_CONFIG_CONTENT);
    assert.equal(content.model, "agentgateway/default");
    assert.deepEqual(Object.keys(content.provider), ["agentgateway"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
