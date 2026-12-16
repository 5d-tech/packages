// What a scene kit sends between the agent and the scene, as `custom`
// events (agent to scene) and `custom` commands (scene to agent). It runs in
// both places, so it imports types only. A proof of concept
// (plans/2026-11-03-scenes-poc.md); none of it is Portal.
//
// Agent to scene:
//   kit.reply  { id, ok, value | error }   the answer to one call
//   kit.note   { text }                    a line for the model's next turn;
//                                          the scene ignores it
//   kit.job    { id, label, status, error? }  background work: running,
//                                          done, failed, cancelled or
//                                          interrupted
//   kit.slot   { slot, seq, value }        keyed state: the newest seq wins
//   kit.patch  { ops }                     id-addressed changes to the page
//   kit.cue    { id, name, data }          an effect played once, never on
//                                          replay
//   kit.request { id, name, data }        asks the scene to do something; the
//                                          scene answers with kit.respond.
//                                          Never acted on in replay
//   kit.chunk  { key, index, count, part } one part of an event too large for
//                                          one: the parts joined are the JSON
//                                          of { name, data }
//   any other name: the app's own push.
//
// Scene to agent:
//   <call name> { id, args }               a call; the agent answers with
//                                          kit.reply
//   kit.cancel  { id, args: { job } }      a call that cancels background work
//   kit.ready   { id, args: null }          the scene is mounted and live: sent
//                                          once per load
//   kit.respond { id, args: { id, ok, value | error } }
//                                          the answer to a kit.request
//   kit.part    { id, args: { key, index, count, part } }
//                                          one part of a call too large for one
//                                          command; the last part's reply is
//                                          the call's
//   any other name: input for the model.

/** The names a scene kit uses for itself. An app's names must not start
 * with `kit.`. */
export const KIT = {
  reply: "kit.reply",
  note: "kit.note",
  job: "kit.job",
  slot: "kit.slot",
  patch: "kit.patch",
  cue: "kit.cue",
  chunk: "kit.chunk",
  cancel: "kit.cancel",
  part: "kit.part",
  ready: "kit.ready",
  request: "kit.request",
  respond: "kit.respond",
} as const;

/** The statuses of background work. */
export const JOB_STATUSES = [
  "running",
  "done",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** One id-addressed change to the page (the same operations morphy's
 * canvas takes). A target is an element id. */
export type PatchOp =
  | { op: "fill"; target: string; html: string }
  | { op: "replace"; target: string; html: string }
  | { op: "append"; target: string; html: string }
  | { op: "prepend"; target: string; html: string }
  | { op: "remove"; target: string }
  | { op: "text"; target: string; text: string }
  | { op: "attr"; target: string; name: string; value: string | null };

/** The most bytes of JSON one scene event or command carries
 * (`SCENE_JSON_MAX_BYTES` in Portal.md, "Scene limits"). */
export const SCENE_JSON_MAX_BYTES = 65_536;

/** The bytes of JSON past which the kit sends data in parts: under the
 * limit, with room for the envelope of a part. */
export const CHUNK_AT_BYTES = 60_000;

/** The most bytes of text in one part. */
export const PART_MAX_BYTES = 40_000;

/** The UTF-8 length of a string. */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Splits text into parts of at most `max` UTF-8 bytes each, never inside
 * a character. */
export function splitUtf8(text: string, max = PART_MAX_BYTES): string[] {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const char of text) {
    const size = utf8Bytes(char);
    if (bytes + size > max && part !== "") {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  if (part !== "" || parts.length === 0) parts.push(part);
  return parts;
}

/** Collects parts by key until each whole arrives. */
export class Parts {
  readonly #pending = new Map<string, string[]>();
  readonly #seen = new Map<string, Set<number>>();

  /** Adds one part; returns the whole text once every part is in. */
  add(key: string, index: number, count: number, part: string) {
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(count) ||
      index < 0 ||
      index >= count ||
      count > 10_000
    )
      throw new Error("a part is out of range");
    const parts =
      this.#pending.get(key) ?? Array.from({ length: count }, () => "");
    const seen = this.#seen.get(key) ?? new Set<number>();
    parts[index] = part;
    seen.add(index);
    this.#pending.set(key, parts);
    this.#seen.set(key, seen);
    if (seen.size < count) return undefined;
    this.#pending.delete(key);
    this.#seen.delete(key);
    return parts.join("");
  }
}
