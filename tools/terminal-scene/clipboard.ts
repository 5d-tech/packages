// Copy the focused browser selection on a person's request in the terminal host.
import { execFile } from "node:child_process";
import type { Page } from "playwright-core";
import type { KittyFrames } from "./graphics";

/** Let editors supply their full selection, including virtualized offscreen lines. */
export async function selectedText(page: Page): Promise<string> {
  for (const frame of page.frames()) {
    const text = await frame
      .evaluate(() => {
        const element = document.activeElement;
        if (
          !document.hasFocus() ||
          !element ||
          element instanceof HTMLIFrameElement
        )
          return "";
        if (
          element instanceof HTMLTextAreaElement ||
          element instanceof HTMLInputElement
        )
          return element.value.slice(
            element.selectionStart ?? 0,
            element.selectionEnd ?? 0,
          );
        const data = new DataTransfer();
        element.dispatchEvent(
          new ClipboardEvent("copy", {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
        return (
          data.getData("text/plain") || window.getSelection()?.toString() || ""
        );
      })
      .catch(() => "");
    if (text) return text;
  }
  return "";
}

/** Write through the local Mac pasteboard, or the terminal's OSC 52 clipboard. */
export async function copySelection(
  page: Page,
  terminal: Pick<KittyFrames, "send">,
) {
  const text = await selectedText(page);
  if (!text) return false;
  if (
    process.platform === "darwin" &&
    !process.env.SSH_CONNECTION &&
    !process.env.SSH_TTY
  ) {
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        "/usr/bin/pbcopy",
        { env: { ...process.env, LC_ALL: "en_US.UTF-8" } },
        (error) => (error ? reject(error) : resolve()),
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(text, "utf8");
    });
  } else {
    await terminal.send(
      `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`,
    );
  }
  return true;
}
