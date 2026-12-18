// Time-ordered protocol IDs and the session ID floor (Portal.md, "Time-ordered
// IDs"). Command, turn, and scene IDs carry a UUIDv7, whose first 48 bits are a
// millisecond timestamp. A checkpoint then stores one number — the highest ID
// timestamp it covers — instead of every ID it has seen, and an engine refuses a
// first receipt at or below that floor. This keeps checkpoint state a constant
// size for a session of any age.

/** How far ahead of the engine's clock a new ID may be stamped (10 minutes). */
export const ID_FUTURE_TOLERANCE_MS = 10 * 60 * 1000;

/** A canonical, hyphenated UUID whose version nibble is 7 and variant is RFC 9562. */
const UUID_V7 =
  /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

/**
 * What a writer has learned of one engine's clock from its refusals: the
 * offset of the engine's clock from ours, and the highest ID floor seen. A
 * writer whose clock is behind an engine, or behind IDs another writer
 * stamped, would otherwise have every new ID refused after a checkpoint.
 *
 * Keep one per engine: an `AgentClient` holds its own, so the facts that one
 * engine reports never move the IDs sent to another. A floor or a clock that
 * a hostile engine reports would otherwise make every other engine refuse
 * this process's new IDs as in the future.
 */
export class EngineClock {
  #offsetMs = 0;
  #floorMs = 0;

  /**
   * Records the `serverTime` and `idFloor` (RFC 3339) of a refusal, so the
   * IDs made after it are stamped at the engine's time and above its floor.
   * The floor only rises.
   */
  observe(
    info: { serverTime?: string; idFloor?: string },
    localNow: number = Date.now(),
  ): void {
    const serverTime =
      info.serverTime === undefined ? Number.NaN : Date.parse(info.serverTime);
    // An offset under a second is the response's travel time, not skew.
    if (Number.isFinite(serverTime)) {
      const offset = serverTime - localNow;
      this.#offsetMs = Math.abs(offset) < 1000 ? 0 : offset;
    }
    const floor =
      info.idFloor === undefined ? Number.NaN : Date.parse(info.idFloor);
    if (Number.isFinite(floor)) this.#floorMs = Math.max(this.#floorMs, floor);
  }

  /** The time a new ID is stamped with: the engine's clock as this writer
   * knows it, and always after the highest floor seen. */
  now(): number {
    return Math.max(Date.now() + this.#offsetMs, this.#floorMs + 1);
  }

  /** A new `turnId`, stamped at this engine's clock. */
  newTurnId(): string {
    return newTimeOrderedId(this.now());
  }

  /** A new `commandId`, stamped at this engine's clock. */
  newCommandId(): string {
    return newTimeOrderedId(this.now());
  }
}

/** The clock of the free ID helpers below: what a writer with its own
 * transport teaches them with {@link observeEngineClock}. `AgentClient` does
 * not use it; each client keeps its own {@link EngineClock}. */
const processClock = new EngineClock();

/**
 * Records the `serverTime` and `idFloor` (RFC 3339) of a refusal in the clock
 * of the free ID helpers (`newTurnId`, `newCommandId`, `newTimeOrderedId`,
 * `newSceneId`), so the IDs they make after it are stamped at the engine's
 * time and above its floor. A writer with its own transport, which talks to
 * one engine, calls this for every refusal that carries them. The floor only
 * rises.
 */
export function observeEngineClock(
  info: { serverTime?: string; idFloor?: string },
  localNow: number = Date.now(),
): void {
  processClock.observe(info, localNow);
}

/** The time a new ID of the free helpers is stamped with. */
function writerNow(): number {
  return processClock.now();
}

/**
 * Returns a new UUIDv7: a 48-bit Unix millisecond timestamp, then 74 random
 * bits. IDs from one process are not strictly ordered within a millisecond;
 * nothing in the protocol needs that. With no `now`, the stamp is the
 * engine's clock as learned by {@link observeEngineClock}, above any floor
 * seen.
 */
export function newTimeOrderedId(now: number = writerNow()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let ms = Math.max(0, Math.floor(now));
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A new `turnId` for a prompt or custom command. */
export function newTurnId(): string {
  return newTimeOrderedId();
}

/** A new `commandId`, the idempotency key of one command. */
export function newCommandId(): string {
  return newTimeOrderedId();
}

/**
 * A new scene installation ID. The prefix only makes logs easier to read. An
 * engine passes its session's floor, so an ID it makes is never at or below
 * IDs a writer with a faster clock stamped.
 */
export function newSceneId(floorMs = 0): string {
  return `scene-${newTimeOrderedId(Math.max(writerNow(), floorMs + 1))}`;
}

/**
 * Returns the millisecond timestamp of the LAST UUIDv7 inside `id`, or
 * undefined when it contains none. A derived ID such as `turn-cap-<uuid>`
 * takes its time from the UUID it contains. An ID with no UUIDv7 (a legacy
 * UUIDv4, or a fixed name such as `opening`) has no timestamp.
 */
export function idTimestampMs(id: string): number | undefined {
  const matches = id.match(UUID_V7);
  const last = matches?.at(-1);
  if (last === undefined) return undefined;
  return Number.parseInt(last.replaceAll("-", "").slice(0, 12), 16);
}

/** Why a first receipt of an ID is refused, or undefined when it is accepted. */
export type IdFloorViolation = "below-floor" | "in-future";

/**
 * Applies the two first-receipt rules to one ID: at or below the floor is a
 * possible reuse of an ID that a checkpoint covered, and a stamp later than
 * the engine's clock plus the tolerance would push the floor past the IDs of
 * every correct writer. An ID with no timestamp counts as below every floor
 * once a floor exists: a checkpoint may have covered it, and the engine no
 * longer holds the IDs it covered.
 */
export function checkIdAgainstFloor(
  id: string,
  floor: number,
  now: number = Date.now(),
  toleranceMs: number = ID_FUTURE_TOLERANCE_MS,
): IdFloorViolation | undefined {
  const stamp = idTimestampMs(id);
  if (stamp === undefined) return floor > 0 ? "below-floor" : undefined;
  if (stamp <= floor) return "below-floor";
  if (stamp > now + toleranceMs) return "in-future";
  return undefined;
}

/** Raises `floor` to the timestamp of `id` when the ID carries a later one. */
export function raiseIdFloor(floor: number, id: string | undefined): number {
  if (id === undefined) return floor;
  const stamp = idTimestampMs(id);
  return stamp !== undefined && stamp > floor ? stamp : floor;
}
