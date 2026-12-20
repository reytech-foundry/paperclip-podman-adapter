// Offline tests for the SLSA v1 predicate and the cosign verify-attestation
// output checks. They import the exact module the workflow runs
// (.github/scripts/slsa-provenance.mjs); nothing is copied or mocked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertPredicate,
  buildPredicate,
  verifyProvenanceOutput,
  verifySbomOutput,
} from "./slsa-provenance.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, "fixtures/slsa-provenance");
const script = resolve(here, "slsa-provenance.mjs");
const read = (name) => readFileSync(resolve(fixtures, name), "utf8");

function runVerifyCli(fixture) {
  return spawnSync(
    process.execPath,
    [
      script,
      "verify-provenance",
      "--log",
      resolve(fixtures, fixture),
      "--digest",
      DIGEST,
      "--git-ref",
      GIT_REF,
    ],
    { encoding: "utf8" },
  );
}

const DIGEST =
  "sha256:4baaae9d97bed85e5bb0d83726de699b1272e239e734a9710e7728715fa04e5a";
const GIT_REF = "19cee3cded406bbfe5d38c259674a2950f5254e3";
const OTHER_GIT_REF = "3a9b14dcfd7c7e9a736769b56bed53cf29657d64";

function rejects(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.match(error.message, pattern);
    return true;
  });
}

test("valid v1 DSSE envelope passes provenance verification", () => {
  const result = verifyProvenanceOutput(read("valid-v1.txt"), DIGEST, GIT_REF);
  assert.equal(result.predicateType, "https://slsa.dev/provenance/v1");
  assert.equal(
    result.invocationId,
    "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/46734055408",
  );
  assert.ok(result.matched >= 1);
  assert.ok(result.gitCommits.length >= 1);
  assert.ok(result.gitCommits.every((c) => c === GIT_REF));
});

test("valid v1 exits 0 and prints the actual predicate type", () => {
  const cli = runVerifyCli("valid-v1.txt");
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
  assert.match(
    cli.stdout,
    /^provenance_predicate_type=https:\/\/slsa\.dev\/provenance\/v1$/m,
  );
});

test("valid v1 envelope inside an array with the SBOM still passes", () => {
  const result = verifyProvenanceOutput(
    read("valid-v1-with-sbom-array.txt"),
    DIGEST,
    GIT_REF,
  );
  assert.ok(result.matched >= 1);
});

test("human-readable noise around a valid v1 envelope is tolerated", () => {
  const result = verifyProvenanceOutput(
    read("valid-v1-with-noise.txt"),
    DIGEST,
    GIT_REF,
  );
  assert.ok(result.matched >= 1);
});

test("wrong predicate type fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("wrong-predicate-type.txt"), DIGEST, GIT_REF),
    /no SLSA provenance attestation/,
  );
});

test("v0.2 predicate type is rejected and the CLI exits non-zero", () => {
  rejects(
    () => verifyProvenanceOutput(read("v0-2-predicate-type.txt"), DIGEST, GIT_REF),
    /no SLSA provenance attestation/,
  );
  const cli = runVerifyCli("v0-2-predicate-type.txt");
  assert.notEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
});

test("bogus .../NOT-A-VERSION predicate type is rejected and the CLI exits non-zero", () => {
  rejects(
    () => verifyProvenanceOutput(read("bogus-predicate-type.txt"), DIGEST, GIT_REF),
    /no SLSA provenance attestation/,
  );
  const cli = runVerifyCli("bogus-predicate-type.txt");
  assert.notEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
});

test("post-round-trip runDetails.metadata.invocationId is required", () => {
  rejects(
    () => verifyProvenanceOutput(read("wrong-invocation-field.txt"), DIGEST, GIT_REF),
    /runDetails\.metadata\.invocationId/,
  );
});

test("v1 predicate with runDetails.builder but no metadata is rejected (cosign v2.5.2 shape)", () => {
  rejects(
    () => verifyProvenanceOutput(read("v1-no-metadata.txt"), DIGEST, GIT_REF),
    /runDetails\.metadata\.invocationId is missing/,
  );
  const cli = runVerifyCli("v1-no-metadata.txt");
  assert.notEqual(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
});

test("wrong subject digest fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("wrong-subject-digest.txt"), DIGEST, GIT_REF),
    /no SLSA provenance attestation/,
  );
});

test("missing resolvedDependencies gitCommit fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("no-gitcommit.txt"), DIGEST, GIT_REF),
    /no resolvedDependencies\[\*\]\.digest\.gitCommit/,
  );
});

test("mismatched gitCommit fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("mismatched-gitcommit.txt"), DIGEST, GIT_REF),
    new RegExp(`does not equal git_ref ${GIT_REF}`),
  );
});

test("empty output fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("empty.txt"), DIGEST, GIT_REF),
    /no JSON attestation envelope/,
  );
});

test("non-JSON noise fails provenance verification", () => {
  rejects(
    () => verifyProvenanceOutput(read("non-json.txt"), DIGEST, GIT_REF),
    /no JSON attestation envelope/,
  );
});

test("cyclonedx verifier accepts an SBOM attestation and rejects a v1-only output", () => {
  const result = verifySbomOutput(read("valid-sbom.txt"), DIGEST);
  assert.equal(result.predicateType, "https://cyclonedx.org/bom");
  rejects(
    () => verifySbomOutput(read("valid-v1.txt"), DIGEST),
    /no cyclonedx SBOM attestation/,
  );
});

test("predicate built from run facts passes assertPredicate", () => {
  const predicate = buildPredicate({
    repository: "reytech-foundry/paperclip-podman-adapter",
    gitRef: GIT_REF,
    workflowRef:
      "reytech-foundry/paperclip-podman-adapter/.github/workflows/publish-runtime-image.yml@refs/tags/v1.0.0",
    runId: "46734055408",
    runAttempt: "1",
    runUrl:
      "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/46734055408",
    serverUrl: "https://github.com",
  });
  const result = assertPredicate(predicate, GIT_REF);
  assert.deepEqual(result.gitCommits, [GIT_REF]);
  const expectedUrl =
    "https://github.com/reytech-foundry/paperclip-podman-adapter/.github/workflows/publish-runtime-image.yml@refs/tags/v1.0.0";
  assert.equal(predicate.buildDefinition.buildType, expectedUrl);
  assert.equal(predicate.runDetails.builder.id, expectedUrl);
  assert.equal(
    predicate.runDetails.metadata.invocationId,
    "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/46734055408",
  );
});

test("assertPredicate rejects a predicate whose gitCommit is not git_ref", () => {
  const predicate = buildPredicate({
    repository: "reytech-foundry/paperclip-podman-adapter",
    gitRef: GIT_REF,
    workflowRef:
      "reytech-foundry/paperclip-podman-adapter/.github/workflows/publish-runtime-image.yml@refs/tags/v1.0.0",
    runId: "46734055408",
    runAttempt: "1",
    runUrl:
      "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/46734055408",
    serverUrl: "https://github.com",
  });
  predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit = OTHER_GIT_REF;
  rejects(
    () => assertPredicate(predicate, GIT_REF),
    /does not equal git_ref/,
  );
});

const workflowFile = resolve(
  here,
  "../workflows/publish-runtime-image.yml",
);
const workflowText = readFileSync(workflowFile, "utf8");

function workflowStep(name) {
  const start = workflowText.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `workflow step not found: ${name}`);
  const rest = workflowText.slice(start);
  const next = rest.indexOf("\n      - name: ");
  return next === -1 ? rest : rest.slice(0, next);
}

test("workflow attests the exact SLSA v1 predicate URI with --replace", () => {
  const step = workflowStep("Attest the cosign SLSA v1 provenance");
  assert.match(
    step,
    /(?:\$COSIGN_BIN"?|cosign)\s+attest/,
    "attest step does not run cosign attest",
  );
  assert.match(
    step,
    /(?:\$COSIGN_BIN"?|cosign)\s+attest[\s\S]*--replace/,
    "attest step must pass --replace so the stale malformed v1 attestation is removed",
  );
  assert.match(
    step,
    /--type\s+"?https:\/\/slsa\.dev\/provenance\/v1"?/,
    "attest step must pass the exact https://slsa.dev/provenance/v1 predicate URI",
  );
  assert.doesNotMatch(
    step,
    /--type\s+slsaprovenance1/,
    "attest step must not use the slsaprovenance1 alias that drops invocationId",
  );
});

test("workflow verifies the exact SLSA v1 predicate URI, not the alias", () => {
  const step = workflowStep("Verify the cosign SLSA v1 provenance attestation");
  assert.match(
    step,
    /(?:\$COSIGN_BIN"?|cosign)\s+verify-attestation[\s\S]*--type\s+"?https:\/\/slsa\.dev\/provenance\/v1"?/,
    "verify step must select the exact https://slsa.dev/provenance/v1 predicate URI",
  );
  assert.doesNotMatch(
    step,
    /--type\s+slsaprovenance1/,
    "verify step must not use the slsaprovenance1 alias",
  );
});

test("workflow key-based signing steps receive the protected key password", () => {
  for (const name of [
    "Sign the immutable image digest with the adapter key",
    "Attest and verify the CycloneDX SBOM on the immutable digest",
    "Attest the cosign SLSA v1 provenance",
  ]) {
    const step = workflowStep(name);
    assert.match(
      step,
      /--key\s+"?\$COSIGN_KEY_FILE"?/,
      `${name} must sign with the materialized adapter key`,
    );
    assert.match(
      step,
      /env:[\s\S]*COSIGN_PASSWORD:\s*\$\{\{\s*secrets\.COSIGN_PASSWORD\s*\}\}/,
      `${name} must receive COSIGN_PASSWORD in its own environment; env vars do not persist across workflow steps`,
    );
  }
});

test("workflow scans the immutable digest with supported syft options", () => {
  const step = workflowStep("Generate CycloneDX JSON SBOM for the immutable digest");
  assert.match(
    step,
    /syft\s+"?registry:\$IMAGE_REF"?\s+-o\s+cyclonedx-json/,
    "release SBOM step must scan the immutable registry digest",
  );
  assert.match(step, /oci-archive:/, "dry-run SBOM step must scan the local OCI archive");
  assert.doesNotMatch(workflowText, /--registry-auth-file/, "syft v1.57.2 does not accept --registry-auth-file");
});
