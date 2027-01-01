// GAP-11 cross-repo host-free acceptance checks for adapter generic contracts.
// Offline, deterministic, invented aliases and tool entries only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest } from "../../image/runtime-tools.mjs";
import {
  BUNDLED_PLUGIN_PATH,
  OpencodeConfigError,
  inspectStagedOpencodeConfig,
  reconcileOpencodeExecEnv
} from "../src/opencodeConfig.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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

function stagedDoc(aliases = ["default", "elevated-alias"], selected = "default") {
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
    agent: {
      title: { disable: true },
      summary: { disable: true },
      compaction: { disable: true }
    },
    compaction: { auto: false }
  };
}

test("invented tool entry is accepted by the manifest with no code or Dockerfile change", () => {
  const manifest = JSON.parse(readFileSync(resolve(root, "image/tools.json"), "utf8"));
  assert.equal(manifest.tools.some((tool) => tool.name === "ripwire" && tool.version === "0.7.3"), true);
  const extended = structuredClone(manifest);
  extended.tools.push({
    name: "example-tool",
    version: "1.2.3",
    source_repository: "example-org/example-tool",
    source_url: "https://github.com/example-org/example-tool/releases/download/v1.2.3/example-tool-1.2.3-linux-x64.tar.gz",
    sha256: "a".repeat(64),
    install_path: "/usr/local/bin/example-tool",
    version_check: "example-tool --version"
  });
  assert.equal(validateManifest(extended).length, 2);
  const badChecksum = structuredClone(extended);
  badChecksum.tools[1].sha256 = "not-a-checksum";
  assert.throws(() => validateManifest(badChecksum), /sha256/);
});

test("tool-release promotion workflow contract is declarative and never auto-merges or releases", () => {
  const workflow = readFileSync(resolve(root, ".github/workflows/promote-tool-release.yml"), "utf8");
  for (const required of [
    "repository_dispatch",
    "schedule:",
    "workflow_dispatch:",
    "tag:",
    "tool-release-tools.mjs plan",
    "tool-release-tools.mjs verify-and-update",
    "tool-release-tools.mjs select-sync-pr",
    "tool-release-tools.mjs render-pr-body",
    "No auto-merge and no automatic image release were performed."
  ]) {
    assert.equal(workflow.includes(required), true, `missing workflow contract fragment: ${required}`);
  }
  assert.equal(workflow.includes("pull_request_reviews"), false);
  assert.equal(workflow.includes("gh pr merge"), false);
});

test("multi-alias enforcement allows authorized switches and denies unauthorized aliases", () => {
  const inspection = inspectStagedOpencodeConfig(stagedDoc(["default", "elevated-alias"]));
  assert.deepEqual(inspection.aliases, ["default", "elevated-alias"]);
  const switched = reconcileOpencodeExecEnv(
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: "agentgateway/elevated-alias",
        agent: { build: { model: "agentgateway/elevated-alias" } },
        mode: { legacy: { model: "agentgateway/default" } }
      })
    },
    inspection
  );
  assert.equal(switched.OPENCODE_MODEL, "agentgateway/elevated-alias");
  const content = JSON.parse(switched.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.agent.build.model, "agentgateway/elevated-alias");
  assert.equal(content.mode.legacy.model, "agentgateway/default");

  const single = inspectStagedOpencodeConfig(stagedDoc(["default"], "default"));
  assert.throws(
    () => reconcileOpencodeExecEnv(
      { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "agentgateway/elevated-alias" }) },
      single
    ),
    (error) => error instanceof OpencodeConfigError
  );
  assert.throws(
    () => reconcileOpencodeExecEnv({ OPENCODE_MODEL: "agentgateway/elevated-alias" }, single),
    (error) => error instanceof OpencodeConfigError
  );
  assert.throws(
    () => reconcileOpencodeExecEnv(
      { OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { build: { model: "openai/other" } } }) },
      inspection
    ),
    (error) => error instanceof OpencodeConfigError
  );
});
