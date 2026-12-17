#!/usr/bin/env node
// Shared implementation of the SLSA v1 provenance predicate and the checks
// applied to `cosign verify-attestation` output.
//
// The workflow invokes this file for every step (build predicate, assert it
// before upload, verify the cosign output). The offline tests import the same
// exported functions, so the workflow and the tests cannot drift apart.

import { readFileSync, writeFileSync } from "node:fs";

export const SLSA_V1_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
export const CYCLONEDX_PREDICATE_TYPE = "https://cyclonedx.org/bom";
export const WORKFLOW_FILE = ".github/workflows/publish-runtime-image.yml";

function fail(message) {
  throw new Error(message);
}

export function buildPredicate({
  repository,
  gitRef,
  workflowRef,
  runId,
  runAttempt,
  runUrl,
  serverUrl,
}) {
  const forField = (name, value) => {
    if (typeof value !== "string" || value.length === 0) {
      fail(`missing required fact ${name}`);
    }
    return value;
  };
  const repo = forField("repository", repository);
  const ref = forField("gitRef", gitRef);
  const wfRef = forField("workflowRef", workflowRef);
  const run = forField("runId", runId);
  const attempt = forField("runAttempt", runAttempt);
  const invocation = forField("runUrl", runUrl);
  const server = forField("serverUrl", serverUrl);

  if (!/^[0-9a-f]{40}$/.test(ref)) {
    fail(`gitRef is not a full 40-character lowercase commit SHA: '${ref}'`);
  }

  // github.workflow_ref already contains "<repo>/<workflow>@<ref>", so prefixing
  // only the server keeps buildType and builder.id well-formed.
  const workflowUrl = `${server}/${wfRef}`;
  return {
    buildDefinition: {
      buildType: workflowUrl,
      externalParameters: {
        git_ref: ref,
        workflow_ref: wfRef,
        run_id: run,
        run_attempt: attempt,
      },
      internalParameters: {},
      resolvedDependencies: [
        {
          uri: `git+https://github.com/${repo}@${ref}`,
          digest: { gitCommit: ref },
        },
      ],
    },
    runDetails: {
      builder: { id: workflowUrl },
      metadata: { invocationId: invocation },
    },
  };
}

export function assertPredicate(predicate, gitRef) {
  if (!predicate || typeof predicate !== "object" || Array.isArray(predicate)) {
    fail("predicate is not a JSON object");
  }
  if (!/^[0-9a-f]{40}$/.test(gitRef)) {
    fail(`git_ref is not a full 40-character lowercase commit SHA: '${gitRef}'`);
  }
  const buildDefinition = predicate.buildDefinition;
  if (!buildDefinition || typeof buildDefinition !== "object") {
    fail("predicate.buildDefinition is missing");
  }
  const buildType = buildDefinition.buildType;
  if (typeof buildType !== "string" || !buildType.includes(WORKFLOW_FILE)) {
    fail(`predicate.buildDefinition.buildType does not name ${WORKFLOW_FILE}`);
  }
  const external = buildDefinition.externalParameters;
  if (!external || typeof external !== "object") {
    fail("predicate.buildDefinition.externalParameters is missing");
  }
  for (const key of ["git_ref", "workflow_ref", "run_id", "run_attempt"]) {
    if (typeof external[key] !== "string" || external[key].length === 0) {
      fail(`predicate.buildDefinition.externalParameters.${key} is missing`);
    }
  }
  if (external.git_ref !== gitRef) {
    fail(
      `predicate.buildDefinition.externalParameters.git_ref (${external.git_ref}) does not equal git_ref (${gitRef})`,
    );
  }
  const deps = buildDefinition.resolvedDependencies;
  if (!Array.isArray(deps) || deps.length === 0) {
    fail("predicate.buildDefinition.resolvedDependencies is missing");
  }
  const commits = [];
  for (const [i, dep] of deps.entries()) {
    if (!dep || typeof dep !== "object") {
      fail(`predicate.buildDefinition.resolvedDependencies[${i}] is not an object`);
    }
    const commit = dep.digest && dep.digest.gitCommit;
    if (typeof commit !== "string" || commit.length === 0) {
      fail(`predicate.buildDefinition.resolvedDependencies[${i}].digest.gitCommit is missing`);
    }
    commits.push(commit);
  }
  if (commits.length < 1) {
    fail("predicate has no resolvedDependencies gitCommit");
  }
  const mismatched = [...new Set(commits.filter((c) => c !== gitRef))];
  if (mismatched.length > 0) {
    fail(
      `predicate resolvedDependencies gitCommit ${mismatched.join(",")} does not equal git_ref ${gitRef}`,
    );
  }
  const runDetails = predicate.runDetails;
  if (!runDetails || typeof runDetails !== "object") {
    fail("predicate.runDetails is missing");
  }
  if (!runDetails.builder || typeof runDetails.builder.id !== "string" || runDetails.builder.id.length === 0) {
    fail("predicate.runDetails.builder.id is missing");
  }
  if (!runDetails.metadata || typeof runDetails.metadata.invocationId !== "string") {
    fail("predicate.runDetails.metadata.invocationId is missing");
  }
  return { gitCommits: commits };
}

// cosign prints one JSON DSSE envelope per attestation (one per line) and may
// print human-readable lines around them. Accept a whole JSON document/array or
// newline-delimited JSON, and unwrap a base64 DSSE payload when present.
export function parseEnvelopes(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return [];
  }
  const candidates = [];
  try {
    const whole = JSON.parse(text);
    if (Array.isArray(whole)) candidates.push(...whole);
    else candidates.push(whole);
  } catch {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) candidates.push(...parsed);
        else candidates.push(parsed);
      } catch {
        // Non-JSON verification noise on the merged stdout/stderr stream.
      }
    }
  }
  const statements = [];
  for (const envelope of candidates) {
    if (!envelope || typeof envelope !== "object") continue;
    if (typeof envelope.payload === "string") {
      try {
        statements.push(JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")));
      } catch {
        // Not a DSSE envelope with a decodable in-toto statement.
      }
      continue;
    }
    statements.push(envelope);
  }
  return statements;
}

function subjectMatchesDigest(statement, wanted) {
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  return subjects.some(
    (subject) => subject && subject.digest && subject.digest.sha256 === wanted,
  );
}

export function verifyProvenanceOutput(text, digest, gitRef) {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    fail(`registry digest is not a sha256 digest: '${digest}'`);
  }
  if (!/^[0-9a-f]{40}$/.test(gitRef)) {
    fail(`git_ref is not a full 40-character lowercase commit SHA: '${gitRef}'`);
  }
  const wanted = digest.replace(/^sha256:/, "");
  const statements = parseEnvelopes(text);
  if (statements.length === 0) {
    fail("verified output contained no JSON attestation envelope");
  }
  let matched = 0;
  const gitCommits = [];
  const matchedPredicateTypes = new Set();
  const invocationIds = [];
  for (const statement of statements) {
    const predicateType = statement && statement.predicateType;
    // Fail closed on the exact SLSA v1 predicate type. A future v2, a v0.2
    // attestation, and a bogus ".../NOT-A-VERSION" are not v1 provenance.
    if (predicateType !== SLSA_V1_PREDICATE_TYPE) continue;
    if (!subjectMatchesDigest(statement, wanted)) continue;

    const predicate = statement.predicate;
    const runDetails = predicate && predicate.runDetails;
    const metadata = runDetails && runDetails.metadata;
    const invocationId = metadata && metadata.invocationId;
    if (typeof invocationId !== "string" || invocationId.length === 0) {
      fail(
        "verified provenance runDetails.metadata.invocationId is missing; the post-round-trip SLSA v1 field must be invocationId (lowercase d)",
      );
    }

    matched += 1;
    matchedPredicateTypes.add(predicateType);
    invocationIds.push(invocationId);
    const buildDefinition = predicate && predicate.buildDefinition;
    const deps = buildDefinition && Array.isArray(buildDefinition.resolvedDependencies)
      ? buildDefinition.resolvedDependencies
      : [];
    for (const dep of deps) {
      const commit = dep && dep.digest && dep.digest.gitCommit;
      if (typeof commit === "string") gitCommits.push(commit);
    }
  }
  if (matched < 1) {
    fail(`no SLSA provenance attestation for digest ${digest} was found in the verified output`);
  }
  if (gitCommits.length < 1) {
    fail(
      `no resolvedDependencies[*].digest.gitCommit was found in the verified provenance; cannot bind it to ${gitRef}`,
    );
  }
  const mismatched = [...new Set(gitCommits.filter((c) => c !== gitRef))];
  if (mismatched.length > 0) {
    fail(
      `provenance resolvedDependencies gitCommit ${mismatched.join(",")} does not equal git_ref ${gitRef}`,
    );
  }
  return {
    predicateType: [...matchedPredicateTypes][0],
    invocationId: invocationIds[0],
    matched,
    gitCommits,
  };
}

export function verifySbomOutput(text, digest) {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    fail(`registry digest is not a sha256 digest: '${digest}'`);
  }
  const wanted = digest.replace(/^sha256:/, "");
  const statements = parseEnvelopes(text);
  if (statements.length === 0) {
    fail("verified SBOM output contained no JSON attestation envelope");
  }
  let matched = 0;
  for (const statement of statements) {
    const predicateType = statement && statement.predicateType;
    if (predicateType !== CYCLONEDX_PREDICATE_TYPE) continue;
    if (!subjectMatchesDigest(statement, wanted)) continue;
    matched += 1;
  }
  if (matched < 1) {
    fail(`no cyclonedx SBOM attestation for digest ${digest} was found in the verified output`);
  }
  return { predicateType: CYCLONEDX_PREDICATE_TYPE, matched };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      fail(`missing value for --${key}`);
    }
    out[key] = value;
    i += 1;
  }
  return out;
}

const [, , command, ...rest] = process.argv;

if (command) {
  try {
    const args = parseArgs(rest);
    if (command === "build-predicate") {
      const predicate = buildPredicate({
        repository: args.repository,
        gitRef: args["git-ref"],
        workflowRef: args["workflow-ref"],
        runId: args["run-id"],
        runAttempt: args["run-attempt"],
        runUrl: args["run-url"],
        serverUrl: args["server-url"],
      });
      if (!args.out) fail("--out is required");
      writeFileSync(args.out, `${JSON.stringify(predicate, null, 2)}\n`);
      console.log(`predicate_written=${args.out}`);
    } else if (command === "assert-predicate") {
      if (!args.file) fail("--file is required");
      if (!args["git-ref"]) fail("--git-ref is required");
      const predicate = JSON.parse(readFileSync(args.file, "utf8"));
      const result = assertPredicate(predicate, args["git-ref"]);
      console.log("provenance_predicate_assertion=pass");
      console.log(`provenance_git_commit=${args["git-ref"]}`);
      console.log(`provenance_git_commit_count=${result.gitCommits.length}`);
    } else if (command === "verify-provenance") {
      if (!args.log) fail("--log is required");
      if (!args.digest) fail("--digest is required");
      if (!args["git-ref"]) fail("--git-ref is required");
      const text = readFileSync(args.log, "utf8");
      const result = verifyProvenanceOutput(text, args.digest, args["git-ref"]);
      console.log("provenance_attestation_check=pass");
      console.log(`provenance_predicate_type=${result.predicateType}`);
      console.log(`provenance_attestation_subjects_matched=${result.matched}`);
      console.log(`provenance_git_commit=${[...new Set(result.gitCommits)].join(",")}`);
      console.log("provenance_git_commit_assertion=pass");
    } else if (command === "verify-sbom") {
      if (!args.log) fail("--log is required");
      if (!args.digest) fail("--digest is required");
      const text = readFileSync(args.log, "utf8");
      const result = verifySbomOutput(text, args.digest);
      console.log("sbom_attestation_check=pass");
      console.log(`sbom_predicate_type=${result.predicateType}`);
      console.log(`sbom_attestation_subjects_matched=${result.matched}`);
    } else {
      fail(`unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
