import test from "node:test";
import assert from "node:assert/strict";
import {
  assertLeaseLifecycle,
  assertEnvironmentEventOrder,
  createEnvironmentTestHarness
} from "@paperclipai/plugin-sdk/testing";
import worker, { manifest, DRIVER_KEY } from "../src/index.js";
import { FakePodman, createFakeHostFacts, VALID_CONFIG } from "./support/fakes.js";

test("worker default export is a sealed plugin definition", () => {
  assert.ok(worker && typeof worker === "object");
  assert.ok(worker.definition);
  assert.equal(typeof worker.definition.setup, "function");
  assert.equal(Object.isFrozen(worker), true);
});

test("environment test harness accepts the definition and records a full lease lifecycle", async () => {
  // The harness hooks are bound to the production deps; inject a fake engine via
  // a second harness built from the injectable factory to keep this offline.
  const { createPodmanPlugin } = await import("../src/plugin.js");
  const fake = new FakePodman();
  const plugin = createPodmanPlugin({
    podmanRunner: fake.runner(),
    hostFacts: createFakeHostFacts()
  });
  const h = createEnvironmentTestHarness({
    manifest,
    config: {},
    environmentDriver: {
      driverKey: DRIVER_KEY,
      onValidateConfig: plugin.definition.onEnvironmentValidateConfig,
      onProbe: plugin.definition.onEnvironmentProbe,
      onAcquireLease: plugin.definition.onEnvironmentAcquireLease,
      onReleaseLease: plugin.definition.onEnvironmentReleaseLease,
      onStopLease: plugin.definition.onEnvironmentStopLease,
      onInspectLease: plugin.definition.onEnvironmentInspectLease,
      onDestroyLease: plugin.definition.onEnvironmentDestroyLease,
      onRealizeWorkspace: plugin.definition.onEnvironmentRealizeWorkspace,
      onExecute: plugin.definition.onEnvironmentExecute
    }
  });

  const base = {
    driverKey: DRIVER_KEY,
    companyId: "company-1",
    environmentId: "environment-1",
    config: VALID_CONFIG,
    runId: "run-harness"
  };

  const validation = await h.validateConfig({ driverKey: DRIVER_KEY, config: VALID_CONFIG });
  assert.equal(validation.ok, true, validation.errors?.join("; "));

  const probe = await h.probe(base);
  assert.equal(probe.ok, true);

  const lease = await h.acquireLease(base);
  assert.match(lease.providerLeaseId, /^podman:\/\//);

  const observed = await h.inspectLease({ ...base, providerLeaseId: lease.providerLeaseId });
  assert.equal(observed.state, "active");

  await h.releaseLease({ ...base, providerLeaseId: lease.providerLeaseId });

  assertEnvironmentEventOrder(h.environmentEvents, [
    "validateConfig",
    "probe",
    "acquireLease",
    "inspectLease",
    "releaseLease"
  ]);
  const lifecycle = assertLeaseLifecycle(h.environmentEvents, "environment-1");
  assert.equal(lifecycle.acquire.result.providerLeaseId, lease.providerLeaseId);
});
