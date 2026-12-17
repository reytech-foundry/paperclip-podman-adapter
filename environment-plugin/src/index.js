/**
 * Worker entrypoint loaded by the Paperclip plugin host.
 *
 * The host spawns this module as its own child process (`node src/index.js`)
 * and speaks JSON-RPC over stdin/stdout. Keep the default export a sealed
 * PaperclipPlugin; named exports are only for local tests. `runWorker` starts
 * the RPC host only when this module is the process entrypoint, so importing
 * it for tests stays side-effect free.
 */

import { runWorker } from "@paperclipai/plugin-sdk";
import { createPodmanPlugin } from "./plugin.js";
import manifest, { DRIVER_KEY } from "./manifest.js";

const plugin = createPodmanPlugin();

export { DRIVER_KEY, manifest, createPodmanPlugin };
export default plugin;

runWorker(plugin, import.meta.url);
