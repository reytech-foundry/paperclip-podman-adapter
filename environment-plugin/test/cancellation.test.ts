import test from "node:test";
import assert from "node:assert/strict";
import { createPodmanPlugin } from "../src/plugin.js";
import { FakePodman, createFakeHostFacts, VALID_CONFIG } from "./support/fakes.js";

function build(options = {}) {
  const fake = new FakePodman(options);
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts()
  });
  const subscriptions = [];
  const logs = [];
  const ctx = {
    logger: {
      info: (message, fields) => logs.push({ level: "info", message, fields }),
      warn: (message, fields) => logs.push({ level: "warn", message, fields }),
      error: (message, fields) => logs.push({ level: "error", message, fields })
    },
    events: {
      on: (name, filter, handler) => {
        subscriptions.push({ name, filter, handler });
        return () => {};
      }
    }
  };
  return { fake, plugin, hooks: plugin.definition, subscriptions, logs, ctx };
}

const baseParams = {
  driverKey: "paperclip-podman",
  companyId: "company-1",
  environmentId: "environment-1",
  config: VALID_CONFIG
};

function cancelEvent(runId, companyId = "company-1") {
  return {
    eventId: "evt-cancel",
    eventType: "agent.run.cancelled",
    occurredAt: "2026-12-17T00:00:00Z",
    companyId,
    entityId: runId,
    entityType: "heartbeat_run",
    payload: { runId, agentId: "agent-1", status: "cancelled" }
  };
}

test("acquire subscribes to agent.run.cancelled per company and exposes multi-company config", async () => {
  const { hooks, ctx, subscriptions, plugin } = build();
  assert.equal(plugin.definition.multiCompanyConfig, true);
  await hooks.setup(ctx);
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-sub-1" });
  const sub = subscriptions.find((entry) => entry.name === "agent.run.cancelled");
  assert.ok(sub, "expected an agent.run.cancelled subscription");
  assert.deepEqual(sub.filter, { companyId: "company-1" });
  assert.equal(subscriptions.filter((entry) => entry.name === "agent.run.cancelled").length, 1);
});

test("cancel event removes the run's containers by label and is idempotent", async () => {
  const { fake, hooks, ctx, subscriptions } = build();
  await hooks.setup(ctx);
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-cancel-1" });
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-keep-2" });
  assert.equal(fake.containers.has("pc-run-cancel-1"), true);

  const handler = subscriptions.find((entry) => entry.name === "agent.run.cancelled").handler;
  await handler(cancelEvent("run-cancel-1"));
  assert.equal(fake.containers.has("pc-run-cancel-1"), false);
  assert.equal(fake.containers.has("pc-run-keep-2"), true);

  const psCall = fake.calls.find((call) => call.argv.includes("ps"));
  assert.ok(psCall);
  assert.ok(psCall.argv.includes("label=io.paperclip.podman.managed=true"));
  assert.ok(psCall.argv.includes("label=io.paperclip.podman.run=run-cancel-1"));

  const callsAfterFirst = fake.calls.length;
  await handler(cancelEvent("run-cancel-1"));
  assert.equal(fake.containers.has("pc-run-cancel-1"), false);
  assert.equal(fake.containers.has("pc-run-keep-2"), true);
  assert.ok(fake.calls.length > callsAfterFirst, "duplicate event still lists and finds nothing to remove");
  assert.equal(fake.calls.filter((call) => call.argv[1] === "rm").length, 1, "container removed exactly once");
});

test("cancel event ignores missing or unsafe run ids without calling podman", async () => {
  const { fake, hooks, ctx, subscriptions } = build();
  await hooks.setup(ctx);
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-safe-1" });
  const handler = subscriptions.find((entry) => entry.name === "agent.run.cancelled").handler;
  const before = fake.calls.length;
  await handler({ eventType: "agent.run.cancelled", companyId: "company-1", payload: {} });
  await handler({ eventType: "agent.run.cancelled", companyId: "company-1", payload: { runId: "bad run;rm" } });
  assert.equal(fake.calls.length, before);
  assert.equal(fake.containers.has("pc-run-safe-1"), true);
});

test("onConfigChanged subscribes for a company before any acquire hook", async () => {
  const { fake, hooks, ctx, subscriptions } = build();
  await hooks.setup(ctx);
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-orphan-1" });
  // A fresh worker only has stored config; it must still clean an orphan by label.
  const fresh = build();
  await fresh.hooks.setup(fresh.ctx);
  await fresh.hooks.onConfigChanged(VALID_CONFIG, { companyId: "company-1" });
  const sub = fresh.subscriptions.find((entry) => entry.name === "agent.run.cancelled");
  assert.ok(sub);
  assert.deepEqual(sub.filter, { companyId: "company-1" });
});

test("cancel cleanup removes a foreign-label container only when managed+run labels match", async () => {
  const { fake, hooks, ctx, subscriptions } = build();
  await hooks.setup(ctx);
  await hooks.onEnvironmentAcquireLease({ ...baseParams, runId: "run-owned-1" });
  // Plant an unrelated container carrying only the run label, not the managed label.
  fake.containers.set("foreign-1", "running");
  fake.labels.set("foreign-1", { "io.paperclip.podman.run": "run-owned-1" });
  const handler = subscriptions.find((entry) => entry.name === "agent.run.cancelled").handler;
  await handler(cancelEvent("run-owned-1"));
  assert.equal(fake.containers.has("pc-run-owned-1"), false);
  assert.equal(fake.containers.has("foreign-1"), true);
});
