/**
 * Read-only host fact probes used by configuration validation.
 *
 * The real implementation only reads: it never creates a container, writes a
 * file, changes a cgroup, or runs Podman. Tests inject a deterministic fake.
 */

import fs from "node:fs";
import os from "node:os";

/** @typedef {{ runtimeDirReadableWritable(path: string): boolean, cgroupDelegated(path: string): boolean, binaryExecutable(path: string): boolean, subidRanges(user?: string): { subuid: boolean, subgid: boolean }, currentUser(): string }} HostFacts */

/** @returns {HostFacts} */
export function createRealHostFacts() {
  return {
    currentUser() {
      return os.userInfo().username;
    },
    runtimeDirReadableWritable(path) {
      try {
        const stat = fs.statSync(path);
        if (!stat.isDirectory()) return false;
        fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    cgroupDelegated(path) {
      if (!path.startsWith("/sys/fs/cgroup/") && !path.startsWith("/run/paperclip/")) return false;
      try {
        fs.accessSync(`${path}/cgroup.controllers`, fs.constants.R_OK);
        return true;
      } catch {
        return false;
      }
    },
    binaryExecutable(path) {
      try {
        fs.accessSync(path, fs.constants.X_OK);
        return fs.statSync(path).isFile();
      } catch {
        return false;
      }
    },
    subidRanges(user) {
      const account = user ?? os.userInfo().username;
      return {
        subuid: hasRange("/etc/subuid", account),
        subgid: hasRange("/etc/subgid", account)
      };
    }
  };
}

function hasRange(file, account) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text
      .split(/\r?\n/)
      .some((line) => {
        const [name, start, count] = line.trim().split(":");
        if (name !== account || !start || !count) return false;
        if (!/^\d+$/.test(start) || !/^\d+$/.test(count)) return false;
        return Number(count) > 0;
      });
  } catch {
    return false;
  }
}
