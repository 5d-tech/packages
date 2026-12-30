// The guest size of a local `aex run`.
//
// `agent.json`'s `env.resources` (axe/specs/file-format.md §5.1) states the
// smallest guest an agent can run in. The CLI sets the CPU and memory
// baselines. Microsandbox picks the writable root disk size unless the
// manifest requests one.
//
// This is a developer's own machine, not a hosted substrate: it can refuse a
// memory request larger than the whole machine (the VM cannot hold more than
// the host has), but it does not verify the guest's limits after boot.

import { open } from "node:fs/promises";
import { totalmem } from "node:os";
import type { AgentManifest } from "@axe-protocol/core";

/** A local run's size before any manifest request: the size it always used. */
export const LOCAL_RUN_VCPUS = 1;
export const LOCAL_RUN_MEMORY_MIB = 1024;

/** The resources passed to microsandbox for one local run. */
export interface LocalRunResources {
  vcpus: number;
  memoryMiB: number;
  diskMiB?: number;
}

/**
 * Raise CPU and memory to the manifest minimums. Leave the disk unset when
 * omitted so existing agents keep the microsandbox default.
 */
export function localRunResources(
  resources: AgentManifest["env"]["resources"],
): LocalRunResources {
  const size: LocalRunResources = {
    vcpus: Math.max(LOCAL_RUN_VCPUS, resources?.vcpus ?? LOCAL_RUN_VCPUS),
    memoryMiB: Math.max(
      LOCAL_RUN_MEMORY_MIB,
      resources?.memoryMiB ?? LOCAL_RUN_MEMORY_MIB,
    ),
  };
  if (resources?.diskMiB !== undefined) size.diskMiB = resources.diskMiB;
  return size;
}

/** The memory this machine can give a guest, in MiB. */
export function hostMemoryMiB(): number {
  return Math.floor(totalmem() / (1024 * 1024));
}

/**
 * Why `aex run` cannot provide a memory minimum, or null when it can. The
 * guest's memory comes from this machine, so a request above its total memory
 * can never boot. The vCPU count is not checked: microsandbox schedules the
 * guest's vCPUs on the host's cores, and an oversubscribed count still runs.
 */
export function unsupportedLocalMemory(
  requestedMiB: number,
  availableMiB: number = hostMemoryMiB(),
): string | null {
  if (requestedMiB <= availableMiB) return null;
  return (
    `agent.json asks for ${requestedMiB} MiB of guest memory, but this machine has ${availableMiB} MiB. ` +
    "Lower env.resources.memoryMiB, or run the agent on a machine that can meet it."
  );
}

export async function checkKvm(): Promise<void> {
  if (process.platform !== "linux") return;
  try {
    const device = await open("/dev/kvm", "r+");
    await device.close();
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause)) throw cause;
    const code = cause.code;
    if (code === "ENOENT" || code === "ENODEV" || code === "ENXIO") {
      throw new Error(
        "AEX cannot start the local VM because /dev/kvm is unavailable. " +
          "Enable KVM on the host. Inside a VM, check that nested virtualization is enabled.",
        { cause },
      );
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        "AEX cannot start the local VM because this shell lacks read/write access to /dev/kvm.\n" +
          "If you already belong to the kvm group, run `newgrp kvm` or sign out and back in, then retry. " +
          "Otherwise, ask your administrator for KVM access.",
        { cause },
      );
    }
    throw cause;
  }
}
