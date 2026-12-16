// Asks the terminal, before the chat UI starts, whether it shows Kitty
// graphics, so a scene can open in a window instead where it cannot.
// https://sw.kovidgoyal.net/kitty/graphics-protocol/#querying-support-and-available-transmission-mediums
import { randomInt } from "node:crypto";

/** How long to wait for any reply. A local terminal answers in a few
 * milliseconds; a slow SSH link may not, and then the answer is unknown. */
export const KITTY_PROBE_TIMEOUT_MS = 500;

const ESC = "\x1b";

/** True once `text` holds a Primary Device Attributes reply (`CSI ? … c`). */
function hasDeviceAttributes(text: string): boolean {
  for (
    let at = text.indexOf(`${ESC}[?`);
    at !== -1;
    at = text.indexOf(`${ESC}[?`, at + 1)
  )
    if (/^[0-9;]*c/.test(text.slice(at + 3))) return true;
  return false;
}

/** What the probe uses of the terminal's input: `process.stdin` on a TTY.
 * It reads the way Ink does (`readable` and `read()`), so the stream is in
 * the state Ink expects when the chat starts. */
export interface ProbeInput {
  readonly isRaw: boolean;
  setRawMode(mode: boolean): void;
  on(event: "readable", listener: () => void): void;
  off(event: "readable", listener: () => void): void;
  read(): Buffer | string | null;
}

/** What the probe uses of the terminal's output. */
export interface ProbeOutput {
  write(text: string): void;
}

/**
 * Sends a one-pixel Kitty graphics query followed by a Primary Device
 * Attributes request (`CSI c`), which every terminal answers. A graphics
 * reply first means Kitty graphics work; the attributes reply alone means
 * they do not. Resolves undefined when the terminal says nothing in time.
 * Run it before anything else reads the terminal: the replies are consumed.
 */
export function probeKittyGraphics(
  input: ProbeInput,
  output: ProbeOutput,
  timeoutMs = KITTY_PROBE_TIMEOUT_MS,
): Promise<boolean | undefined> {
  const id = randomInt(1, 2 ** 31);
  const wasRaw = input.isRaw;
  const answer = Promise.withResolvers<boolean | undefined>();
  let received = "";
  const timer = setTimeout(() => answer.resolve(undefined), timeoutMs);
  const receive = () => {
    for (let chunk = input.read(); chunk !== null; chunk = input.read())
      received += chunk.toString();
    const graphics = received.indexOf(`\x1b_Gi=${id};`);
    if (graphics !== -1)
      return answer.resolve(
        received.startsWith("OK", graphics + `\x1b_Gi=${id};`.length),
      );
    if (hasDeviceAttributes(received)) answer.resolve(false);
  };
  input.setRawMode(true);
  input.on("readable", receive);
  output.write(`\x1b_Gi=${id},s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c`);
  return answer.promise.finally(() => {
    clearTimeout(timer);
    input.off("readable", receive);
    input.setRawMode(wasRaw);
  });
}
