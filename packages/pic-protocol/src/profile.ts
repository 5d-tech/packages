// The PIC wire names and the compatibility rules in axe/specs/agent-process.md.
import type { JsonRecord } from "./contracts";

export const SUMMARY_URI = "rt://user-summary";
const PIC_SUMMARY_URI = "pic://user-summary";

/** Use one registration and one approval identity for both resource names. */
export function resourceKey(uri: string | undefined) {
  return uri === PIC_SUMMARY_URI ? SUMMARY_URI : uri;
}

/** Custom resources keep their original names. */
export function resourceUris(uri: string) {
  return uri === SUMMARY_URI ? [SUMMARY_URI, PIC_SUMMARY_URI] : [uri];
}

/** A single metadata field has identical values for each generation of readers. */
export function picMetadata(fields: JsonRecord): JsonRecord {
  const result: JsonRecord = {};
  for (const [key, value] of Object.entries(fields)) {
    for (const prefix of ["pic", "agrt", "agency.rt"])
      result[`${prefix}/${key}`] = value;
  }
  return result;
}
