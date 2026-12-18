// Tests for the local run size (localResources.ts): `aex run` boots at the
// historical 1 vCPU / 1024 MiB and raises each value to the manifest's
// `env.resources` minimum. The one refusal this machine makes is a memory
// minimum larger than its whole memory.

import { expect, test } from "bun:test";
import {
  hostMemoryMiB,
  LOCAL_RUN_MEMORY_MIB,
  LOCAL_RUN_VCPUS,
  localRunResources,
  unsupportedLocalMemory,
} from "../src/cli/localResources";

test.each([
  ["an absent block", undefined, { vcpus: 1, memoryMiB: 1024 }],
  ["an empty block", {}, { vcpus: 1, memoryMiB: 1024 }],
  ["a memory minimum", { memoryMiB: 2048 }, { vcpus: 1, memoryMiB: 2048 }],
  ["a vCPU minimum", { vcpus: 2 }, { vcpus: 2, memoryMiB: 1024 }],
  [
    "a disk minimum",
    { diskMiB: 16384 },
    { vcpus: 1, memoryMiB: 1024, diskMiB: 16384 },
  ],
  [
    "CPU and memory minimums",
    { vcpus: 2, memoryMiB: 2048 },
    { vcpus: 2, memoryMiB: 2048 },
  ],
  [
    "minimums below the baseline",
    { vcpus: 1, memoryMiB: 256 },
    { vcpus: 1, memoryMiB: 1024 },
  ],
  [
    "the protocol limits",
    { vcpus: 16, memoryMiB: 32768, diskMiB: 131072 },
    { vcpus: 16, memoryMiB: 32768, diskMiB: 131072 },
  ],
])("a local run sizes from %s", (_name, resources, expected) => {
  expect(localRunResources(resources)).toEqual(expected);
});

test("the baseline is the size every earlier run booted", () => {
  expect(LOCAL_RUN_VCPUS).toBe(1);
  expect(LOCAL_RUN_MEMORY_MIB).toBe(1024);
});

test("a memory minimum above the machine's memory names both values", () => {
  expect(unsupportedLocalMemory(2048, 1024)).toBe(
    "agent.json asks for 2048 MiB of guest memory, but this machine has 1024 MiB. " +
      "Lower env.resources.memoryMiB, or run the agent on a machine that can meet it.",
  );
  // Equal is the most this machine can give, and anything below it fits.
  expect(unsupportedLocalMemory(1024, 1024)).toBeNull();
  expect(unsupportedLocalMemory(512, 1024)).toBeNull();
});

test("the host reports a positive memory size", () => {
  expect(hostMemoryMiB()).toBeGreaterThan(0);
});
