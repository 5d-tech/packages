// Trusted host page. Only this frame can invoke the CLI's session bindings.
// The bridge host runs in the CLI (@portal-protocol/core's createSceneBridgeHost);
// this page holds the scene's iframe and relays its port.
import {
  SCENE_IFRAME_ALLOW,
  SCENE_IFRAME_SANDBOX,
  SCENE_MESSAGE_MAX_BYTES,
} from "/sdk.js";

let port;
let visible = true;
let footer = {};
let timer;

/** Keep elapsed time visible even when a long-running tool emits no more events. */
function drawFooter() {
  const { approval, activity, queued, since } = footer;
  document.querySelector("#approval").textContent = approval
    ? `Approval needed · ${approval}`
    : "";
  const seconds =
    since === undefined ? 0 : Math.floor((Date.now() - since) / 1000);
  const elapsed = seconds > 0 ? ` · ${seconds}s` : "";
  const notes = [
    !approval && activity && activity + elapsed,
    queued && `${queued} queued`,
  ].filter(Boolean);
  document.querySelector("#activity").textContent = notes.join(" · ");
}

/** Hidden scenes retain the latest notice without repainting a clock. */
function refreshFooter() {
  clearInterval(timer);
  if (!visible) return;
  drawFooter();
  if (footer.since !== undefined) timer = setInterval(drawFooter, 1000);
}
/** Forwards one message from the scene's port. An oversized message stops
 * the scene here, before it crosses to the CLI; the CLI checks again. */
function relay(data) {
  let text;
  try {
    text = JSON.stringify(data);
  } catch {
    return window.sceneFailure("Scene sent invalid JSON.");
  }
  if (text === undefined) return;
  if (new TextEncoder().encode(text).length > SCENE_MESSAGE_MAX_BYTES)
    return window.sceneFailure("Scene message exceeded the size limit.");
  void window.sceneMessage(text);
}

window.sceneHost = {
  mount(payload) {
    const { scene, documentUrl, generation, windowed } = JSON.parse(payload);
    // A window copies natively (Cmd+C or Ctrl+C); the button is for terminals.
    if (windowed) document.querySelector("#copy").hidden = true;
    const frame = document.createElement("iframe");
    frame.title = scene.title ?? "Scene";
    frame.setAttribute("sandbox", SCENE_IFRAME_SANDBOX);
    frame.setAttribute("allow", SCENE_IFRAME_ALLOW);
    frame.referrerPolicy = "no-referrer";
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }) => relay(data);
    let loads = 0;
    frame.addEventListener("load", () => {
      if (++loads > 1) {
        port.close();
        port = undefined;
        return void window.sceneNavigated();
      }
      frame.contentWindow.postMessage({ type: "connect", generation }, "*", [
        channel.port2,
      ]);
    });
    frame.src = documentUrl;
    document.querySelector("#viewport").replaceChildren(frame);
  },
  post(text) {
    port?.postMessage(JSON.parse(text));
  },
  notice(value) {
    footer = value;
    refreshFooter();
    if (!menu.hidden) refreshCommands();
  },
  visible(value) {
    visible = value;
    refreshFooter();
  },
};
const input = document.querySelector("#message");
const send = document.querySelector("#send");
const copy = document.querySelector("#copy");
// Preserve the selection in the scene when the person clicks the host button.
copy.onmousedown = (event) => event.preventDefault();
copy.onclick = () => window.copySelection();
const status = document.querySelector("output");
const menu = document.querySelector("#commands");
let choices = [],
  selected = 0,
  generation = 0;
let draftingCommand = false,
  draftApprovalId = null;

/** Keep command selection in the host field so the next Enter is explicit. */
function completeCommand(index) {
  input.value = choices[index].value;
  closeCommands();
  input.focus();
}
/** Invalidate outstanding lookups when focus or the draft changes. */
function closeCommands() {
  generation++;
  choices = [];
  menu.hidden = true;
  menu.replaceChildren();
}
/** Use text nodes for host labels and tool descriptions. */
function drawCommands() {
  menu.replaceChildren(
    ...choices.map((choice, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.tabIndex = -1;
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(index === selected));
      button.textContent = `${choice.value}  ${choice.detail}`;
      button.onmousedown = (event) => event.preventDefault();
      button.onclick = () => completeCommand(index);
      return button;
    }),
  );
  menu.hidden = !choices.length;
  menu.children[selected]?.scrollIntoView({ block: "nearest" });
}
/** Query the commands currently available in this chat. */
async function refreshCommands() {
  const prefix = input.value.trimStart();
  if (document.activeElement !== input || !/^\/[\w-]*(?: \d*)?$/.test(prefix))
    return closeCommands();
  // Drop stale matches before the trip to the host. Enter must see the
  // options for the text currently in the field, even on a slow terminal.
  const previous = choices[selected]?.value;
  choices = choices.filter((choice) =>
    choice.value.startsWith(prefix.toLowerCase()),
  );
  selected = Math.max(
    0,
    choices.findIndex((choice) => choice.value === previous),
  );
  drawCommands();
  const request = ++generation;
  const options = await window.chatCommandChoices(prefix).catch(() => []);
  if (request !== generation) return;
  const focused = choices[selected]?.value;
  choices = options;
  selected = Math.max(
    0,
    choices.findIndex((choice) => choice.value === focused),
  );
  drawCommands();
}
input.oninput = () => {
  const command = input.value.trimStart().startsWith("/");
  if (command && !draftingCommand) draftApprovalId = footer.approvalId ?? null;
  draftingCommand = command;
  void refreshCommands();
};
input.onblur = closeCommands;
input.onfocus = refreshCommands;
// Start ready to type. A scene with its own editor can take focus when it opens.
input.focus();
document.querySelector("#chat").onclick = () => window.returnToChat();
input.onkeydown = (event) => {
  if (event.isComposing) return;
  if (!menu.hidden) {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      selected =
        (selected + (event.key === "ArrowUp" ? -1 : 1) + choices.length) %
        choices.length;
      drawCommands();
      return;
    }
    if (
      event.key === "Tab" ||
      (event.key === "Enter" &&
        !event.shiftKey &&
        choices[selected].value !== input.value.trim())
    ) {
      event.preventDefault();
      completeCommand(selected);
      return;
    }
    if (event.key === "Escape") {
      closeCommands();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    input.form.requestSubmit();
    return;
  }
  if (event.key !== "Escape") return;
  const sceneWindow = document.querySelector("#viewport iframe")?.contentWindow;
  sceneWindow?.focus();
  sceneWindow?.postMessage("aex.focusScene", "*");
};
document.querySelector("form").onsubmit = async (event) => {
  event.preventDefault();
  const draft = input.value;
  if (!visible || send.disabled || !draft.trim()) return;
  const id = draftApprovalId;
  draftingCommand = false;
  closeCommands();
  input.value = "";
  input.focus();
  send.disabled = true;

  status.textContent = "";
  try {
    const result = await window.submitChatPrompt(draft, id);
    if (result) {
      if (result.draft !== undefined) {
        input.value = result.draft + (input.value ? `\n${input.value}` : "");
        draftingCommand = input.value.trimStart().startsWith("/");
        draftApprovalId = footer.approvalId ?? null;
      }
      status.textContent = result.message ?? "";
      return;
    }
  } catch {
    // The host binding can disconnect while a turn is in flight.
  } finally {
    send.disabled = false;
    send.textContent = "Send";
  }
  if (!input.value) {
    // Assigning the value fires no input event, so restore the tracking too:
    // a restored command still targets the approval it was typed for.
    input.value = draft;
    draftingCommand = draft.trimStart().startsWith("/");
    draftApprovalId = id;
  }
  status.textContent = "Message didn’t complete. Open chat for details.";
};
