/**
 * Resolve the Paperclip SDK packages from the checked-in lockfile closure.
 *
 * Dependencies are installed from environment-plugin/package-lock.json into
 * environment-plugin/node_modules. Set PAPERCLIP_PACKAGES_ROOT to override.
 * This module never scans npm caches and never starts Podman or the host.
 */

import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "../..");

function discoverRoot() {
  if (process.env.PAPERCLIP_PACKAGES_ROOT) {
    return process.env.PAPERCLIP_PACKAGES_ROOT;
  }
  const local = path.join(packageRoot, "node_modules");
  if (fs.existsSync(path.join(local, "@paperclipai", "plugin-sdk", "package.json"))) {
    return local;
  }
  throw new Error(
    "Cannot find the locked @paperclipai/plugin-sdk. Run `npm ci` in environment-plugin or set PAPERCLIP_PACKAGES_ROOT to a node_modules directory that contains @paperclipai/plugin-sdk."
  );
}

const root = discoverRoot();
const packageRoots = {
  "@paperclipai/plugin-sdk": path.join(root, "@paperclipai", "plugin-sdk"),
  "@paperclipai/shared": path.join(root, "@paperclipai", "shared")
};

function resolvePackage(specifier) {
  for (const [name, dir] of Object.entries(packageRoots)) {
    if (specifier === name) {
      const entry = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const rel = entry.exports?.["."]?.import ?? entry.main ?? "index.js";
      return pathToFileURL(path.join(dir, rel)).href;
    }
    if (specifier.startsWith(`${name}/`)) {
      const sub = specifier.slice(name.length + 1);
      const entry = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const exportEntry = entry.exports?.[`./${sub}`]?.import;
      if (exportEntry) return pathToFileURL(path.join(dir, exportEntry)).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = resolvePackage(specifier);
    if (url) return { url, shortCircuit: true };
    return nextResolve(specifier, context);
  }
});
