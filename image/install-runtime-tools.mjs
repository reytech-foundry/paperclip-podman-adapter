#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installStagedTools } from "./runtime-tools.mjs";

export function installRuntimeTools(argv = process.argv.slice(2)) {
  const positional = [];
  let root = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") {
      root = argv[++i];
      if (!root) throw new Error("--root requires a directory");
    } else if (argv[i] === "--manifest") {
      positional[0] = argv[++i];
    } else if (argv[i] === "--tools-dir") {
      positional[1] = argv[++i];
    } else if (!argv[i].startsWith("--")) {
      positional.push(argv[i]);
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  const stagedManifestPath = positional[0] ?? "/tmp/runtime-tools/staged-tools.json";
  const toolsDir = positional[1] ?? "/tmp/runtime-tools";
  return installStagedTools({ stagedManifestPath, toolsDir, root });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    installRuntimeTools();
  } catch (error) {
    process.stderr.write(`install-runtime-tools: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
