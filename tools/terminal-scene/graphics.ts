// Transmits Chromium PNGs to Kitty, using a temporary file when both processes share it.
import { execFileSync } from "node:child_process";
import { constants, fstatSync, write as writeFd } from "node:fs";
import {
  type FileHandle,
  mkdtemp,
  open,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdout } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import {
  allocateImageId,
  encodeKitty,
  type StdinBuffer,
} from "@earendil-works/pi-tui";

/** Write off the event loop: a POSIX TTY can block stdout.write even with a callback. */
async function write(
  fd: number,
  sequence: string | Buffer,
  signal: AbortSignal,
) {
  const bytes = Buffer.isBuffer(sequence) ? sequence : Buffer.from(sequence);
  let offset = 0;
  let progress = performance.now();
  while (!signal.aborted && offset < bytes.length) {
    const count = await new Promise<number>((resolve, reject) => {
      writeFd(
        fd,
        bytes,
        offset,
        Math.min(4096, bytes.length - offset),
        null,
        (error, written) => {
          if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK")
            resolve(0);
          else if (error) reject(error);
          else resolve(written);
        },
      );
    });
    if (count === 0) {
      if (performance.now() - progress > 2000)
        throw new Error("Terminal output stalled.");
      await delay(2);
    } else progress = performance.now();
    offset += count;
  }
}

/** Identify terminal capability and geometry replies before routing keyboard input. */
export function terminalReport(sequence: string) {
  return (
    ["\x1b_G", "\x1b]", "\x1bP", "\x1b[?"].some((prefix) =>
      sequence.startsWith(prefix),
    ) ||
    (sequence.startsWith("\x1b[") &&
      /^(?:[0-9;>]*[ctn]|[IO])$/.test(sequence.slice(2)))
  );
}

/** One frame at a time. On a slow terminal Chromium retains the latest painted frame. */
export class KittyFrames {
  readonly id = allocateImageId();
  private output = Promise.resolve();

  private tty?: FileHandle;
  private directory?: string;
  private file?: string;
  constructor(
    private input: StdinBuffer,
    private signal: AbortSignal,
  ) {}

  /** Reopen the same terminal nonblocking without changing stdout for the restored chat. */
  async open() {
    if (process.platform === "win32") return;
    const path =
      process.platform === "linux"
        ? "/proc/self/fd/1"
        : execFileSync("/usr/bin/tty", {
            stdio: [
              fstatSync(0).rdev === fstatSync(stdout.fd).rdev
                ? "inherit"
                : stdout.fd,
              "pipe",
              "pipe",
            ],
            encoding: "utf8",
          }).trimEnd();
    this.tty = await open(
      path,
      constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK,
    );
  }
  /** Terminate a partial graphics command before restoring terminal modes. */
  async restore(sequence: string) {
    await this.output.catch(() => {});
    await write(
      this.tty?.fd ?? stdout.fd,
      "\x18\x1b\\" + sequence,
      AbortSignal.timeout(750),
    );
  }

  /** Keeps mode changes and resize queries outside any partially written image command. */
  send(sequence: string | Buffer, signal = this.signal): Promise<void> {
    this.output = this.output.then(() =>
      write(this.tty?.fd ?? stdout.fd, sequence, signal),
    );
    return this.output;
  }

  /** Route complete terminal replies back to Pixel. User input belongs to the scene host. */
  onReport(listener: (sequence: string) => void) {
    const report = (sequence: string) => {
      if (terminalReport(sequence)) listener(sequence);
    };
    this.input.on("data", report);
    return () => {
      this.input.off("data", report);
    };
  }

  /** Registers before writing so even an immediate terminal reply counts. */
  private async transfer(id: number, command: string): Promise<boolean> {
    if (this.signal.aborted) return false;
    const { promise: response, resolve: finish } =
      Promise.withResolvers<boolean>();
    const receive = (sequence: string) => {
      const prefix = `\x1b_Gi=${id};`;
      if (sequence.startsWith(prefix)) finish(sequence === `${prefix}OK\x1b\\`);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, 750);
    this.input.on("data", receive);
    this.signal.addEventListener("abort", cancel, { once: true });
    try {
      await this.send(command);
      return await response;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", cancel);
      this.input.off("data", receive);
    }
  }

  /** Queries the temporary-file medium with one RGB pixel; SSH uses inline frames. */
  async probe(): Promise<void> {
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
    try {
      this.directory = await mkdtemp(join(tmpdir(), "tty-graphics-protocol-"));
      const file = join(this.directory, "tty-graphics-protocol-frame");
      await writeFile(file, new Uint8Array(3), { mode: 0o600 });
      const probe = allocateImageId();
      const name = Buffer.from(file).toString("base64");
      if (
        await this.transfer(
          probe,
          `\x1b_Ga=q,t=t,f=24,s=1,v=1,i=${probe};${name}\x1b\\`,
        )
      )
        this.file = file;
    } catch {
      // A read-only or separate temporary directory still supports inline images.
    }
  }

  /** The producer owns the named bitmap until the terminal acknowledges this transfer. */
  async drawShared(
    name: string,
    width: number,
    height: number,
  ): Promise<boolean> {
    const ref = Buffer.from(name).toString("base64");
    return this.transfer(
      this.id,
      `\x1b[H\x1b_Ga=T,t=s,f=32,s=${width},v=${height},S=${width * height * 4},i=${this.id},C=1,c=${stdout.columns},r=${stdout.rows};${ref}\x1b\\`,
    );
  }

  /** Reuses the pathname only after the terminal has finished consuming the last frame. */
  async draw(data: string, columns: number, rows: number): Promise<void> {
    if (this.file) {
      try {
        await writeFile(this.file, data, { encoding: "base64", mode: 0o600 });
        const name = Buffer.from(this.file).toString("base64");
        const command = `\x1b[H\x1b_Ga=T,t=t,f=100,i=${this.id},C=1,c=${columns},r=${rows};${name}\x1b\\`;
        if (await this.transfer(this.id, command)) return;
      } catch {
        // Fall back if the filesystem or terminal stops accepting file transfers.
      }
      this.file = undefined;
    }
    if (!this.signal.aborted)
      await this.send(
        "\x1b[H" +
          encodeKitty(data, {
            imageId: this.id,
            columns,
            rows,
            moveCursor: false,
          }),
      );
  }

  /** Removes the probe or final frame if the terminal did not unlink it. */
  async close(): Promise<void> {
    await this.tty?.close();
    if (this.directory)
      await rm(this.directory, { recursive: true, force: true });
  }
}
