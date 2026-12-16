// The startup check for Kitty graphics, against a fake terminal.
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { probeKittyGraphics } from "../src/cli/terminalGraphics";

/** A terminal that answers the probe's query with `reply(id)`. */
function terminal(reply?: (id: string) => string) {
  const raw: boolean[] = [];
  const queued: Buffer[] = [];
  const input = Object.assign(new EventEmitter(), {
    isRaw: false,
    raw,
    /** The terminal writes `text`; the probe reads it on `readable`. */
    send(text: string) {
      queued.push(Buffer.from(text));
      input.emit("readable");
    },
    read() {
      return queued.shift() ?? null;
    },
    setRawMode(mode: boolean) {
      this.isRaw = mode;
      this.raw.push(mode);
      return this;
    },
  });
  const written: string[] = [];
  const output = {
    write(text: string) {
      written.push(text);
      const id = queryId(text);
      if (reply && id) queueMicrotask(() => input.send(reply(id)));
      return true;
    },
  };
  return { input, output, written };
}

const da1 = "\x1b[?62;22c";

/** The image ID of a graphics query, `ESC _Gi=<id>,…`. */
function queryId(text: string): string | undefined {
  const prefix = "\x1b_Gi=";
  return text.startsWith(prefix)
    ? text.slice(prefix.length, text.indexOf(",", prefix.length))
    : undefined;
}

test("a graphics OK before the attributes reply means Kitty graphics work", async () => {
  const t = terminal((id) => `\x1b_Gi=${id};OK\x1b\\${da1}`);
  expect(await probeKittyGraphics(t.input, t.output)).toBe(true);
  // The query asks for one pixel, then for the device attributes.
  const sent = t.written.join("");
  expect(sent).toBe(
    `\x1b_Gi=${queryId(sent)},s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c`,
  );
  // Raw mode is restored afterwards.
  expect(t.input.raw).toEqual([true, false]);
});

test("only the attributes reply, or a graphics error, means no Kitty graphics", async () => {
  const plain = terminal(() => da1);
  expect(await probeKittyGraphics(plain.input, plain.output)).toBe(false);
  const refused = terminal(
    (id) => `\x1b_Gi=${id};ENOTSUPPORTED:no\x1b\\${da1}`,
  );
  expect(await probeKittyGraphics(refused.input, refused.output)).toBe(false);
});

test("a reply split across reads still counts", async () => {
  const t = terminal();
  const answer = probeKittyGraphics(t.input, t.output);
  const id = queryId(t.written.join(""));
  t.input.send(`\x1b_Gi=${id}`);
  t.input.send(`;OK\x1b\\`);
  expect(await answer).toBe(true);
});

test("no reply in time is unknown", async () => {
  const t = terminal();
  expect(await probeKittyGraphics(t.input, t.output, 20)).toBeUndefined();
  expect(t.input.listenerCount("readable")).toBe(0);
});
