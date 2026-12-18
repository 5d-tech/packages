// Small helpers every custom-harness agent needs around a turn and its
// server: one complete chat message, and a clean stop on a signal.

/** The part of a turn's output that writes one assistant message. */
export interface MessageWriter {
  message(): { text(text: string): void; end(): void };
}

/** Emits one complete assistant message. */
export function say(ctx: MessageWriter, text: string): void {
  const message = ctx.message();
  message.text(text);
  message.end();
}

/** Stops `server` and exits on SIGTERM or SIGINT. `stop(true)` closes open
 * streams too, so a turn that waits on a model does not hold the exit. */
export function stopOnSignals(server: {
  stop(closeActiveConnections: boolean): Promise<void>;
}): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      void server.stop(true).then(() => process.exit(0));
    });
}
