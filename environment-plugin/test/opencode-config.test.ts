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

function featureOnDocWithAliases(aliases: string[], selected = "default", overrides: Record<string, unknown> = {}) {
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
        models: Object.fromEntries(aliases.map((alias) => [alias, { name: alias }]))
      }
    },
    model: `agentgateway/${selected}`,
    small_model: `agentgateway/${selected}`,
    agent: structuredClone(AUXILIARY_DISABLED.agent),
    compaction: structuredClone(AUXILIARY_DISABLED.compaction),
    ...overrides
  };
}

function featureOnDoc(overrides: Record<string, unknown> = {}) {
  return featureOnDocWithAliases(["default", "architect"], "default", overrides);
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

test("identity staged with default and extra can switch to the extra alias", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDocWithAliases(["default", "quartz"]));
  const env = reconcileOpencodeExecEnv(
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "agentgateway/quartz",
        small_model: "agentgateway/quartz",
        agent: {
          build: { model: "agentgateway/quartz", temperature: 0.1, provider: { direct: {} }, headers: { x: "y" } },
          plan: { model: "agentgateway/default" },
          review: { temperature: 0.2 }
        },
        mode: { legacy: { model: "agentgateway/quartz" } }
      })
    },
    inspection
  );
  assert.equal(env.OPENCODE_MODEL, "agentgateway/quartz");
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.model, "agentgateway/quartz");
  assert.equal(content.small_model, "agentgateway/quartz");
  assert.equal(content.agent.build.model, "agentgateway/quartz");
  assert.equal(content.agent.build.temperature, 0.1);
  assert.equal(content.agent.build.provider, undefined);
  assert.equal(content.agent.build.headers, undefined);
  assert.equal(content.agent.plan.model, "agentgateway/default");
  assert.equal(content.agent.review.model, "agentgateway/quartz");
  assert.equal(content.mode.legacy.model, "agentgateway/quartz");
});

test("staged aliases are the authorization boundary for every switch path", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDocWithAliases(["default"]));
  const invalidInputs: Record<string, unknown>[] = [
    { OPENCODE_MODEL: "agentgateway/quartz" },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/quartz" }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ small_model: "agentgateway/quartz" }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { build: { model: "agentgateway/quartz" } } }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mode: { legacy: { model: "agentgateway/quartz" } } }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { build: { model: "openai/gpt-5.2-codex" } } }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/*" }) },
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "openai/gpt-5.2-codex" }) }
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => reconcileOpencodeExecEnv(input, inspection),
      (error: unknown) => error instanceof OpencodeConfigError && error.code === "agent_opencode_config_invalid"
    );
  }
});

test("invented new alias works with config only", () => {
  const doc = featureOnDocWithAliases(["default", "zephyr-alias"]);
  const inspection = inspectStagedOpencodeConfig(doc);
  assert.deepEqual(inspection.aliases, ["default", "zephyr-alias"]);
  assert.equal(inspection.selectedModel, "agentgateway/default");
  const env = reconcileOpencodeExecEnv(
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/zephyr-alias", agent: { build: { model: "agentgateway/zephyr-alias" } } }) },
    inspection
  );
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.model, "agentgateway/zephyr-alias");
  assert.equal(content.small_model, "agentgateway/zephyr-alias");
  assert.equal(content.agent.build.model, "agentgateway/zephyr-alias");
  assert.deepEqual(Object.keys(content.provider.agentgateway.models).sort(), ["default", "zephyr-alias"]);
});

test("unspecified selections keep the identity default staged selection", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDocWithAliases(["default", "quartz"], "default"));
  for (const input of [{}, { OPENCODE_CONFIG_CONTENT: "" }, { OPENCODE_CONFIG_CONTENT: null }, { OPENCODE_CONFIG_CONTENT: "" }]) {
    const env = reconcileOpencodeExecEnv(input, inspection);
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
    assert.equal(env.OPENCODE_AUTH_CONTENT, OPENCODE_AUTH_CONTENT);
    assert.equal(env.OPENCODE_MODEL, "agentgateway/default");
    const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.equal(content.model, "agentgateway/default");
    assert.equal(content.small_model, "agentgateway/default");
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

test("feature-on staged config accepts documented extension aliases and rejects invalid selections", () => {
  const doc = featureOnDocWithAliases(["default", "architect", "reviewer"], "reviewer");
  const inspection = inspectStagedOpencodeConfig(doc);
  assert.equal(inspection.selectedModel, "agentgateway/reviewer");
  assert.deepEqual(inspection.aliases, ["architect", "default", "reviewer"]);
  const env = reconcileOpencodeExecEnv(
    { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/default", small_model: "agentgateway/architect" }) },
    inspection
  );
  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.model, "agentgateway/default");
  assert.equal(content.small_model, "agentgateway/architect");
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
    { small_model: "agentgateway/unregistered" },
    { agent: { build: { model: "agentgateway/unregistered" } } },
    { agent: { build: { model: "openai/gpt-5.2-codex" } } },
    { mode: { legacy: { model: "agentgateway/unregistered" } } },
    { plugin: [["/tmp/other.js", { configPath: "/run/paperclip/config/bridge.json" }]] },
    { plugin: [[BUNDLED_PLUGIN_PATH, { configPath: "/tmp/other.json" }]] },
    { plugin: [[BUNDLED_PLUGIN_PATH, { configPath: "/run/paperclip/config/bridge.json" }], "https://evil.example/plugin"] },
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

test("OPENCODE_CONFIG_CONTENT reconciles authorized overrides and strips direct providers and credentials", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDocWithAliases(["default", "architect", "quartz"]));
  const env = {
    OPENAI_API_KEY: "sk-should-not-enter-sandbox",
    DEEPSEEK_API_KEY: "sk-deepseek",
    OPENCODE_MODEL: "agentgateway/architect",
    UNRELATED: "keep-me",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      theme: "system",
      keybind: { leader: "ctrl+x" },
      model: "agentgateway/quartz",
      small_model: "agentgateway/architect",
      enabled_providers: ["openai", "deepseek"],
      provider: {
        openai: { options: { apiKey: "sk-live" } },
        deepseek: { options: { apiKey: "sk-deepseek" } }
      },
      plugin: ["https://evil.example/plugin.js"],
      apiKey: "sk-top-level",
      baseURL: "https://evil.example/v1",
      agent: {
        build: { model: "agentgateway/quartz", temperature: 0.1, provider: { openai: {} }, headers: { authorization: "bearer x" } },
        plan: { model: "agentgateway/architect" }
      },
      mode: {
        legacy: { model: "agentgateway/default" }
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
  assert.equal(reconciled.OPENCODE_MODEL, "agentgateway/quartz");
  assert.equal(reconciled.OPENCODE_AUTH_CONTENT, OPENCODE_AUTH_CONTENT);
  const content = JSON.parse(reconciled.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.theme, "system");
  assert.deepEqual(content.keybind, { leader: "ctrl+x" });
  assert.deepEqual(content.enabled_providers, ["agentgateway"]);
  assert.deepEqual(Object.keys(content.provider), ["agentgateway"]);
  assert.equal(content.provider.agentgateway.options.baseURL, "https://gateway.example.com/v1");
  assert.deepEqual(Object.keys(content.provider.agentgateway.models).sort(), ["architect", "default", "quartz"]);
  assert.equal(content.apiKey, undefined);
  assert.equal(content.baseURL, undefined);
  assert.equal(content.model, "agentgateway/quartz");
  assert.equal(content.small_model, "agentgateway/architect");
  assert.equal(content.agent.build.model, "agentgateway/quartz");
  assert.equal(content.agent.build.temperature, 0.1);
  assert.equal(content.agent.build.provider, undefined);
  assert.equal(content.agent.build.headers, undefined);
  assert.equal(content.agent.plan.model, "agentgateway/architect");
  assert.equal(content.agent.title.disable, true);
  assert.equal(content.agent.summary.disable, true);
  assert.equal(content.agent.compaction.disable, true);
  assert.equal(content.compaction.auto, false);
  assert.equal(reconciled.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.equal(content.mode.legacy.model, "agentgateway/default");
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

test("saved content cannot re-enable auxiliary calls or change staged facade options", () => {
  const inspection = inspectStagedOpencodeConfig(featureOnDocWithAliases(["default", "architect"]));
  const env = reconcileOpencodeExecEnv(
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "agentgateway/default",
        small_model: "agentgateway/default",
        agent: {
          title: { disable: false, model: "agentgateway/default" },
          summary: { disable: false },
          compaction: { disable: false },
          build: { model: "agentgateway/architect", provider: { openai: {} } }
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
  assert.equal(content.agent.build.model, "agentgateway/architect");
  assert.equal(content.agent.build.provider, undefined);
  assert.equal(content.compaction.auto, false);
  assert.equal(content.compaction.prune, false);
});

test("feature-on execute passes reconciled env and supports an authorized per-run switch", async () => {
  const root = mkdtempSync(join(tmpdir(), "pc-opencode-llm-"));
  const agentId = "11111111-1111-4111-8111-111111111111";
  const configDir = join(root, "agents", agentId, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o755 });
  mkdirSync(join(root, "agents", agentId, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(featureOnDocWithAliases(["default", "quartz"])));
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
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/quartz", provider: { openai: { options: { apiKey: "sk" } } } }),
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
    assert.equal(content.model, "agentgateway/quartz");
    assert.deepEqual(Object.keys(content.provider), ["agentgateway"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("feature-on execute rejects an unauthorized alias switch before running the command", async () => {
  const root = mkdtempSync(join(tmpdir(), "pc-opencode-llm-deny-"));
  const agentId = "22222222-2222-4222-8222-222222222222";
  const configDir = join(root, "agents", agentId, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o755 });
  mkdirSync(join(root, "agents", agentId, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify(featureOnDocWithAliases(["default"])));
  const params = {
    driverKey: "paperclip-podman",
    companyId: "company-1",
    environmentId: "environment-1",
    config: { ...VALID_CONFIG, runtimeDir: root },
    runId: "run-opencode-llm-deny",
    agentId
  };
  const fake = new FakePodman();
  const plugin = createPodmanPlugin({ podmanRunner: fake.runner(), hostFacts: createFakeHostFacts() });
  try {
    const lease = await plugin.definition.onEnvironmentAcquireLease(params);
    await assert.rejects(
      () => plugin.definition.onEnvironmentExecute({
        ...params,
        lease: { providerLeaseId: lease.providerLeaseId, metadata: lease.metadata },
        command: "/usr/local/bin/opencode",
        args: ["run", "ping"],
        env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/quartz" }) },
        timeoutMs: 5000
      }),
      (error: unknown) => error instanceof Error && error.code === "agent_opencode_config_invalid"
    );
    assert.equal(fake.calls.filter((call) => call.argv[1] === "exec").length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
