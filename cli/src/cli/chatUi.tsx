// The Ink chat screen. Scene rendering temporarily takes over the same terminal.
import {
  Box,
  type DOMElement,
  render,
  Text,
  useApp,
  useBoxMetrics,
  useInput,
  usePaste,
  useWindowSize,
} from "ink";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ApprovalFeed, ApprovalView } from "./approvalPoller";
import {
  approvalCommandTarget,
  approvalResolutionForCommand,
  type ChatMessage,
  type ChatSessionController,
  type ChatSessionState,
  isApprovalCommand,
  renderApprovalBanner,
  renderPromptPlaceholder,
} from "./chat";
import { plainLabel, toolSummary, transcriptText } from "./chatActivity";
import type { ChatModelControl } from "./chatCommand";
import {
  applyLineEdit,
  chatKeyAction,
  editorWindow,
  type LineEdit,
  type LineState,
  lineOf,
  moveEditorRow,
  transcriptTop,
  wrapTranscript,
} from "./chatInput";
import { renderChatMarkdown } from "./chatMarkdown";
import { CompletionMenu, useChatPicker } from "./chatPicker";
import type { SceneCommandResult } from "./chatScenes";
import { quitConfirmation } from "./quitConfirmation";
import { cliErrorMessage } from "./rpcClient";

/** Which of the two text fields receives typed keys. */
type ChatInputFocus = "prompt" | "url";

const COLOR = {
  border: "#334155",
  focusedBorder: "#38bdf8",
  muted: "#64748b",
  approvalBorder: "#b45309",
  approvalText: "#fbbf24",
} as const;

/** Notes shown under the approval banner when a typed decision did not go through. */
const APPROVAL_RETRY_NOTE =
  "(could not submit the decision — it is still pending; retype to retry)";
const APPROVAL_CHANGED_NOTE =
  "(the pending approval just changed — review it and retype the command)";

interface LineFieldProps {
  line: LineState;
  placeholder: string;
  width: number;
  maxRows: number;
}

/** A growing editor with a caret that stays in view during horizontal and vertical wrapping. */
function LineField({ line, placeholder, width, maxRows }: LineFieldProps) {
  const rows = editorWindow(line, width - 4, maxRows);
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={COLOR.focusedBorder}
      paddingX={1}
      flexShrink={0}
    >
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: display cells have no component state
        <Text key={index} wrap="truncate">
          {row.cursor ? (
            <>
              {plainLabel(row.cursor.before)}
              <Text inverse>{plainLabel(row.cursor.at)}</Text>
              {plainLabel(row.cursor.after)}
            </>
          ) : (
            plainLabel(row.text) || " "
          )}
          {!line.value && <Text dimColor>{placeholder}</Text>}
        </Text>
      ))}
    </Box>
  );
}

const SPEAKER = {
  tool: { label: "Tool", color: "#fbbf24" },
  user: { label: "You", color: "#7dd3fc" },
  assistant: { label: "Agent", color: "#86efac" },
  system: { label: "Session", color: "#94a3b8" },
  error: { label: "Error", color: "#fb7185" },
};

interface ChatRow {
  text: string;
  color?: string;
  bold?: boolean;
}

/** Keeps each speaker distinct and formats assistant replies for the available width. */
function messageRows(message: ChatMessage, width: number): ChatRow[] {
  if (message.tool) {
    return wrapTranscript(transcriptText(message.text), width, true).map(
      (text, i) => ({
        text,
        color: i === 0 ? SPEAKER.tool.color : undefined,
      }),
    );
  }
  const speaker = SPEAKER[message.role];
  const rows: ChatRow[] = [
    { text: speaker.label, color: speaker.color, bold: true },
  ];
  const body = transcriptText(message.text);
  const lines =
    message.role === "assistant"
      ? renderChatMarkdown(body, width)
      : body
          .split("\n")
          .flatMap((line) => wrapTranscript(line, width, /^\s/.test(line)));
  return rows.concat(lines.map((text) => ({ text })));
}

/** Measures the real space left by the composer, approvals and scene controls. */
function useTranscript(messages: ChatMessage[], session: string | undefined) {
  const ref = useRef<DOMElement>(null);
  const { width, height } = useBoxMetrics(ref);
  const [anchor, setAnchor] = useState<{ id: string; line?: number } | null>(
    null,
  );
  // Previously wrapped messages are shared across streaming updates. A new
  // width or session starts a fresh cache.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cache identity depends on both
  const cache = useMemo(
    () => new Map<string, { text: string; rows: ChatRow[] }>(),
    [width, session],
  );
  const { rows, offsets } = useMemo(() => {
    const offsets = new Map<string, number>();
    if (!width) return { rows: [], offsets };
    const result: ChatRow[] = [];
    for (const message of messages) {
      let entry = cache.get(message.id);
      if (!entry || entry.text !== message.text) {
        entry = { text: message.text, rows: messageRows(message, width) };
        cache.set(message.id, entry);
      }
      if (result.length) result.push({ text: "" });
      offsets.set(message.id, result.length);
      for (const row of entry.rows) result.push(row);
    }
    return { rows: result, offsets };
  }, [messages, width, cache]);
  const last = transcriptTop(rows.length, height, null);
  const offset = (at: typeof anchor) =>
    at && offsets.has(at.id)
      ? (offsets.get(at.id) ?? 0) +
        // The blank separator occupies the row just after the message.
        Math.min(at.line ?? 0, cache.get(at.id)?.rows.length ?? 0)
      : null;
  const top = transcriptTop(rows.length, height, offset(anchor));
  return {
    ref,
    rows: rows.slice(top, top + height),
    below: last - top,
    follow: () => setAnchor(null),
    jump: (id: string) => setAnchor({ id }),
    move: (unit: "row" | "page", direction: number) => {
      const step = unit === "page" ? Math.max(height - 1, 1) : 1;
      setAnchor((previous) => {
        const next =
          transcriptTop(rows.length, height, offset(previous)) -
          direction * step;
        if (next >= last) return null;
        const row = Math.max(0, next);
        const entry = [...offsets].findLast(([, start]) => start <= row);
        return entry ? { id: entry[0], line: row - entry[1] } : null;
      });
    },
  };
}

interface ChatAppProps {
  scenes?: import("./chatScenes").ChatScenes;
  controller: ChatSessionController;
  /** Pending MCP approvals for this run (platform mode), resolvable inline. */
  approvals?: ApprovalFeed;
  /** Active model display and live switching (`/model`). */
  modelControl?: ChatModelControl;
  /** Clock for the approval grace window; injectable for tests. */
  now?: () => number;
}

/** A one-line field whose latest value is readable before React re-renders. */
interface LineFieldState {
  /** The value as of the last render, for drawing. */
  line: LineState;
  /**
   * The value as of the last write. A chunk such as "Say hi\r" edits the
   * field and submits it in one tick, before React has re-rendered, so a
   * submit must read this and not `line`.
   */
  latest(): LineState;
  write(line: LineState): void;
}

/** State for one text field; see {@link LineFieldState}. */
function useLineField(initial: string): LineFieldState {
  const [line, setLine] = useState<LineState>(() => lineOf(initial));
  const latest = useRef(line);
  return {
    line,
    latest: () => latest.current,
    write: (next) => {
      latest.current = next;
      setLine(next);
    },
  };
}

/** The agent URL field: a line field that follows the session until edited. */
interface UrlFieldState {
  field: LineFieldState;
  edit(edit: LineEdit): void;
  submit(): void;
  /** Adopts the session's URL unless the user has unsubmitted edits. */
  follow(url: string): void;
}

/**
 * State for the agent URL field. Once the user edits it, the controller's
 * URL stops overwriting what they typed until a submit is accepted;
 * `onAccepted` then hands focus back to the message field.
 */
function useUrlField(
  controller: ChatSessionController,
  onAccepted: () => void,
): UrlFieldState {
  const field = useLineField(controller.getState().url);
  const dirty = useRef(false);
  const submitting = useRef(false);
  return {
    field,
    edit: (edit) => {
      dirty.current = true;
      field.write(applyLineEdit(field.latest(), edit));
    },
    submit: () => {
      if (submitting.current) return;
      submitting.current = true;
      void controller
        .resetAgentUrl(field.latest().value)
        .then((accepted) => {
          dirty.current = !accepted;
          if (!accepted) return;
          field.write(lineOf(controller.getState().url));
          onAccepted();
        })
        .finally(() => {
          submitting.current = false;
        });
    },
    follow: (url) => {
      if (!dirty.current && field.latest().value !== url) {
        field.write(lineOf(url));
      }
    },
  };
}

/** Subscribes to the controller; `onState` sees every snapshot as it arrives. */
function useSessionState(
  controller: ChatSessionController,
  onState: (state: ChatSessionState) => void,
): ChatSessionState {
  const [state, setState] = useState<ChatSessionState>(() =>
    controller.getState(),
  );
  // The callback closes over per-render values; the subscription must not
  // be torn down and rebuilt for that, so it reads the newest one from a ref.
  const latestOnState = useRef(onState);
  latestOnState.current = onState;
  useEffect(
    () =>
      controller.subscribe((next) => {
        setState(next);
        latestOnState.current(next);
      }),
    [controller],
  );
  return state;
}

/** The approval banner: what is pending, a note, and the command handler. */
interface ApprovalBannerState {
  pending: ApprovalView[];
  /** Shown under the banner when a typed decision did not go through. */
  note: string;
  /** Resolve a typed decision against the request visible to that composer. */
  submitCommand(value: string, displayedId?: string | null): Promise<string>;
}

/** State for the MCP approval banner, fed by the run's {@link ApprovalFeed}. */
function useApprovalBanner(
  approvals: ApprovalFeed | undefined,
  now: () => number,
): ApprovalBannerState {
  const [pending, setPending] = useState<ApprovalView[]>([]);
  const [note, setNote] = useState("");
  // When the banner's head approval last changed identity; see
  // approvalCommandTarget for why a young head is not acted on.
  const headChangedAt = useRef(0);
  const livePending = useRef<ApprovalView[]>([]);

  useEffect(
    () =>
      approvals?.subscribe((next) => {
        if (
          JSON.stringify(next[0]) !== JSON.stringify(livePending.current[0])
        ) {
          headChangedAt.current = now();
        }
        livePending.current = next;
        setPending(next);
        setNote("");
      }),
    [approvals, now],
  );

  return {
    pending,
    note,
    submitCommand: async (value, displayedId = pending[0]?.id ?? null) => {
      const current = livePending.current;
      const target = approvalCommandTarget(
        current,
        headChangedAt.current,
        now(),
      );
      let message: string;
      if (!approvals || !current.length) message = "No approval is pending.";
      else if (!target || target.id !== displayedId)
        message = APPROVAL_CHANGED_NOTE;
      else {
        const resolution = approvalResolutionForCommand(value, target);
        if (!resolution || "unavailable" in resolution)
          message = resolution?.unavailable ?? "Unknown approval command.";
        else {
          try {
            const outcome = await approvals.resolve(target.id, resolution);
            message =
              outcome === "already-resolved"
                ? "This request was already resolved."
                : resolution.rule === "connector"
                  ? `Allowed non-destructive tools from ${target.connectorName} in this chat.`
                  : resolution.decision === "deny"
                    ? "Request denied."
                    : "Request approved.";
          } catch {
            message = APPROVAL_RETRY_NOTE;
          }
        }
      }
      setNote(message);
      return message;
    },
  };
}

const noScenes = () => () => {};
const noHint = () => "";
function ChatApp({
  controller,
  approvals,
  modelControl,
  scenes,
  now = Date.now,
}: ChatAppProps) {
  const [activeModel, setActiveModel] = useState(modelControl?.initialModel);
  const { exit, suspendTerminal } = useApp();
  const [quitHint, setQuitHint] = useState("");
  const [confirmQuit] = useState(() => quitConfirmation(setQuitHint));
  useEffect(() => confirmQuit.reset, [confirmQuit]);
  const sceneHint = useSyncExternalStore(
    scenes?.subscribe ?? noScenes,
    scenes?.snapshot ?? noHint,
  );
  useEffect(() => {
    if (!scenes) return;
    scenes.suspend = suspendTerminal;
    scenes.quit = () => exit();
    return () => {
      scenes.suspend = undefined;
      scenes.quit = undefined;
    };
  }, [scenes, exit, suspendTerminal]);
  const { columns, rows } = useWindowSize();
  const [focus, setFocus] = useState<ChatInputFocus>("prompt");
  const prompt = useLineField("");
  const url = useUrlField(controller, () => {
    setFocus("prompt");
    scroll.follow();
  });
  const state = useSessionState(controller, (next) => url.follow(next.url));
  const banner = useApprovalBanner(approvals, now);
  // A typed approval command decides the request that was on screen when its
  // draft began. A request that arrives mid-draft needs a new command.
  const commandDraft = useRef<
    { approvalId: string | null; signInId?: string } | undefined
  >(undefined);
  if (!prompt.line.value.trimStart().startsWith("/"))
    commandDraft.current = undefined;
  else
    commandDraft.current ??= {
      approvalId: banner.pending[0]?.id ?? null,
      signInId: state.signIn?.id,
    };
  const [commandNote, setCommandNote] = useState("");
  const [expanded, setExpanded] = useState(new Set<string>());
  const running = state.messages.some((m) => m.tool && !m.tool.end);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const transcript = useMemo(
    () =>
      state.messages.map((message) => {
        const tool = message.tool;
        if (!tool) return message;
        const open = expanded.has(message.id);
        const label = open || tool.label.length <= 40 ? tool.label : tool.name;
        const lines = [
          `/tool ${tool.number}  ${toolSummary(tool, clock, label)}`,
        ];
        if (open) {
          if (tool.input) lines.push(tool.input);
          if (tool.output) lines.push(tool.output);
        } else if (
          tool.status === "failed" &&
          !tool.needsAccess &&
          tool.output
        ) {
          lines.push(
            tool.output.trimEnd().split("\n").slice(-3).join("\n").slice(-800),
          );
        }
        return { ...message, text: lines.join("\n") };
      }),
    [state.messages, expanded, clock],
  );
  const scroll = useTranscript(transcript, state.sessionId);
  useEffect(() => {
    if (!scenes) return;
    scenes.onReturnToTool = scroll.jump;
    return () => {
      scenes.onReturnToTool = undefined;
    };
  }, [scenes, scroll.jump]);
  const commands = [
    ...(modelControl
      ? [
          {
            value: "/model",
            detail: activeModel
              ? `Show or switch model (${activeModel})`
              : "Show or switch model",
          },
        ]
      : []),
    { value: "/connection", detail: "Edit the agent URL" },
    { value: "/permissions", detail: "Show current Portal permissions" },
    ...(scenes?.choices() ?? []),
  ];
  if (state.signInStatus)
    commands.push({
      value: "/signout",
      detail: "Sign out of this agent and exit chat",
    });
  if (state.signIn) {
    if (!state.signIn.waiting)
      commands.push({
        value: "/signin",
        detail: "Open Portal sign-in in your browser",
      });
    commands.push({ value: "/skip", detail: "Decline Portal sign-in" });
  }
  const head = banner.pending[0];
  if (head) {
    const target = head.grant?.capability ?? head.toolName;
    for (const [value, verb] of [
      ["/approve", "Approve"],
      ["/always", "Always allow"],
      ["/allow-all-tools", "Allow non-destructive tools in this chat from"],
      ["/deny", "Deny"],
    ] as const) {
      const decision = approvalResolutionForCommand(value, head);
      if (decision && !("unavailable" in decision))
        commands.push({
          value,
          detail: `${verb} ${value === "/allow-all-tools" ? head.connectorName : target}`,
        });
    }
  }
  for (const item of state.queue) {
    commands.push(
      { value: `/edit ${item.id}`, detail: item.text },
      { value: `/drop ${item.id}`, detail: item.text },
    );
  }
  for (const message of [...state.messages].reverse()) {
    if (message.tool)
      commands.push({
        value: `/tool ${message.tool.number}`,
        detail: message.tool.label,
      });
  }
  const picker = useChatPicker(
    prompt.line,
    focus === "prompt",
    controller.canSteer()
      ? [
          ...commands,
          { value: "/steer", detail: "Send input to the active turn" },
        ]
      : commands,
    controller,
    state,
  );

  /** Both host composers dispatch the same local commands before sending agent text. */
  const runCommand = (
    command: string,
    approvalId?: string | null,
  ): SceneCommandResult | Promise<SceneCommandResult> | undefined => {
    const inChat = (action: () => void) => {
      if (approvalId !== undefined && scenes) scenes.showChat(action);
      else action();
    };
    if (command === "/permissions") {
      const scope = controller.grantedScope();
      return {
        message: scope
          ? `Current access · ${scope}`
          : "No Portal OAuth permissions granted.",
      };
    }
    if (command === "/signout") {
      if (!state.signInStatus)
        return { message: "No Portal sign-in for this chat." };
      return controller.signOut().then(
        () => {
          exit();
          return {};
        },
        () => {
          exit(
            new Error(
              "Signed out locally. The provider could not confirm revocation.",
            ),
          );
          return {};
        },
      );
    }
    if (command === "/signin" || command === "/skip") {
      // Ink can deliver the entire command and Enter in one read.
      const id = commandDraft.current
        ? commandDraft.current.signInId
        : state.signIn?.id;
      if (!id || id !== state.signIn?.id || approvalId !== undefined)
        return {
          message:
            "No matching sign-in request. Type /signin when prompted in chat.",
        };
      controller.answerSignIn(id, command === "/signin");
      return {};
    }
    if (isApprovalCommand(command))
      return banner
        .submitCommand(
          command,
          approvalId === undefined
            ? commandDraft.current?.approvalId
            : approvalId,
        )
        .then((message) => ({ message }));
    if (command === "/connection") {
      inChat(() => setFocus("url"));
      return {};
    }
    if (command === "/model") {
      if (!modelControl)
        return { message: "Model is not reported for this connection." };
      const current = activeModel ?? "(platform default)";
      if (!modelControl.list) {
        return {
          message: `Model: ${current}. Restart with --model <id> to change it.`,
        };
      }
      setCommandNote(`Model: ${current} · loading available models…`);
      return modelControl
        .list()
        .then((models) => {
          const names = models.map((m) => m.model);
          const listText =
            names.length > 0
              ? `Available: ${names.join(", ")}`
              : "No switchable models listed.";
          const hint = modelControl.switch
            ? "Use /model <id> or /model auto to switch."
            : "Restart with --model <id> to change it.";
          return { message: `Model: ${current}. ${listText}. ${hint}` };
        })
        .catch((error) => ({
          message: `Model: ${current}. Could not list models: ${cliErrorMessage(error)}`,
        }));
    }
    if (command.startsWith("/model ")) {
      const target = command.slice("/model ".length).trim();
      if (!target) return { message: "Usage: /model <id> (or /model auto)" };
      if (state.isStreaming)
        return {
          message:
            "Wait for the current turn to finish before switching models.",
        };
      if (!modelControl?.switch)
        return {
          message:
            "Live model switching is not available here; restart with --model <id>.",
        };
      setCommandNote(`Switching model to ${target}…`);
      return modelControl
        .switch(target)
        .then((pinned) => {
          setActiveModel(pinned);
          return { message: `Model switched to ${pinned}.` };
        })
        .catch((error) => ({
          message: `Could not switch model: ${cliErrorMessage(error)}`,
        }));
    }
    if (/^\/(edit|drop) (\d+)$/.test(command)) {
      const [verb, id] = command.split(" ");
      const queued = controller.takeQueued(Number(id));
      if (queued === undefined)
        return { message: "That message is no longer queued." };
      return verb === "/edit"
        ? { draft: queued }
        : { message: `Dropped queued message #${id}.` };
    }
    if (/^\/tool \d+$/.test(command)) {
      const message = state.messages.find(
        (m) => m.tool?.number === Number(command.slice(6)),
      );
      if (!message) return { message: "No such tool call." };
      inChat(() => {
        setExpanded((current) => {
          const next = new Set(current);
          if (approvalId === undefined && next.has(message.id))
            next.delete(message.id);
          else next.add(message.id);
          return next;
        });
        scroll.jump(message.id);
      });
      return {};
    }
    if (scenes?.command(command)) return {};
    return undefined;
  };
  useLayoutEffect(() => {
    if (!scenes) return;
    scenes.commands = {
      choices: (prefix) =>
        commands
          .filter((c) => c.value.startsWith(prefix.toLowerCase()))
          .slice(0, 8),
      run: async (text, approvalId) =>
        runCommand(text.trim(), approvalId) ?? {
          message: "Unknown command. Type / to see available commands.",
          draft: text,
        },
    };
    return () => {
      scenes.commands = undefined;
    };
  });
  const submitPrompt = () => {
    const value = prompt.latest().value;
    const command = value.trim();
    if (!command) return;
    if (command === "/steer") {
      prompt.write(lineOf("/steer "));
      return;
    }
    if (command.startsWith("/steer ")) {
      void controller.steer(command.slice("/steer ".length));
      scroll.follow();
      prompt.write(lineOf(""));
      return;
    }
    const result = runCommand(command);
    if (!result) {
      if (!controller.sendOrQueue(value)) return;
      scroll.follow();
    }
    if (result instanceof Promise) {
      // Approval commands report through the banner's note instead.
      if (!isApprovalCommand(command)) {
        void result.then((resolved) => {
          setCommandNote(resolved.message ?? "");
        });
      }
      commandDraft.current = undefined;
      prompt.write(lineOf(""));
      return;
    }
    setCommandNote(result?.message ?? "");
    commandDraft.current = undefined;
    prompt.write(lineOf(result?.draft ?? ""));
  };
  const submitFocused = focus === "url" ? url.submit : submitPrompt;
  const editFocused = (edit: LineEdit) => {
    if (focus === "url") url.edit(edit);
    else prompt.write(applyLineEdit(prompt.latest(), edit, true));
  };

  useInput((input, key) => {
    if (key.eventType === "release") return;
    // Ink can deliver two raw ETX bytes together in one terminal read.
    if (input === "\x03\x03") {
      exit();
      return;
    }
    if (
      key.ctrl &&
      !key.shift &&
      !key.meta &&
      !key.super &&
      !key.hyper &&
      (input === "c" || input === "\x03")
    ) {
      if (key.eventType !== "repeat" && confirmQuit.press()) exit();
      return;
    }
    confirmQuit.reset();
    if (picker.active) {
      if (key.escape) {
        picker.dismiss();
        return;
      }
      if (key.upArrow || key.downArrow) {
        picker.move(key.upArrow ? -1 : 1);
        return;
      }
      if (key.tab && !key.shift && picker.options.length) {
        const next = picker.complete();
        if (next) prompt.write(next);
        return;
      }
      if (
        key.return &&
        !key.shift &&
        !key.meta &&
        picker.options.length &&
        prompt.line === prompt.latest() &&
        picker.options[picker.index]?.value !== prompt.latest().value &&
        prompt.latest().value.startsWith("/")
      ) {
        const next = picker.complete();
        if (next) prompt.write(next);
        return;
      }
    }
    if (key.escape) {
      if (focus === "url") setFocus("prompt");
      else if (state.signIn) controller.answerSignIn(state.signIn.id, false);
      else if (state.isStreaming) controller.abort();
      return;
    }
    if (
      focus === "prompt" &&
      (key.upArrow || key.downArrow) &&
      prompt.latest().value
    ) {
      const moved = moveEditorRow(
        prompt.latest(),
        columns - 6,
        key.upArrow ? -1 : 1,
      );
      if (moved) {
        prompt.write(moved);
        return;
      }
    }
    if (focus !== "url" && scroll.below && key.end) {
      scroll.follow();
      return;
    }
    const action = chatKeyAction(input, key);
    switch (action.kind) {
      case "openScene":
        scenes?.command("/scene");
        break;
      case "switchFocus":
        setFocus((current) => (current === "url" ? "prompt" : "url"));
        break;
      case "newline":
        if (focus === "prompt") editFocused({ kind: "insert", text: "\n" });
        break;
      case "submit":
        submitFocused();
        break;
      case "scroll":
        scroll.move(action.unit, action.direction);
        break;
      case "type":
        if (action.edit) editFocused(action.edit);
        if (action.submits) submitFocused();
        break;
    }
  });

  usePaste((text) => {
    confirmQuit.reset();
    editFocused({ kind: "insert", text });
  });

  const editingUrl = focus === "url";
  const controlsRef = useRef<DOMElement>(null);
  const controls = useBoxMetrics(controlsRef);
  // Header, help line, and editor borders occupy five rows before the draft.
  const compactHeader = rows < controls.height + 6;
  const draftRows = Math.max(
    1,
    Math.min(
      6,
      Math.floor(rows / 4),
      rows - controls.height - (compactHeader ? 4 : 5),
    ),
  );
  const fieldWidth = Math.max(1, columns - 2);
  const status = state.signIn
    ? state.signIn.waiting
      ? "Waiting for browser"
      : "Waiting for approval"
    : state.isStreaming
      ? "Responding"
      : state.status === "ready"
        ? "Ready"
        : state.status;
  const latestTool = state.messages.findLast((message) => message.tool)?.tool;
  const hints = picker.active
    ? "↑↓ select   Tab complete   Esc dismiss"
    : editingUrl
      ? "Enter connect   Esc back"
      : state.signIn
        ? state.signIn.waiting
          ? "Esc cancel"
          : "Enter submit command   Esc decline"
        : scroll.below
          ? `↑↓ scroll   End latest · ${scroll.below} rows below`
          : state.isStreaming
            ? controller.canCancel()
              ? "Enter queue   Esc stop   Shift+Enter newline"
              : "Enter queue   Shift+Enter newline"
            : columns >= 80
              ? "Enter send   Shift+Enter newline   / commands   @ files   PgUp history"
              : columns >= 52
                ? "Enter send   Shift+Enter newline   Tab connection"
                : "Enter send · Tab connection";
  return (
    <Box flexDirection="column" width={columns} height={rows} paddingX={1}>
      <Box
        borderStyle="single"
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderBottom={!compactHeader}
        borderColor={COLOR.border}
        flexShrink={0}
        justifyContent="space-between"
        gap={1}
      >
        <Text bold wrap="truncate-end">
          {plainLabel(state.name ?? state.url).replace(/\s+/g, " ")}
        </Text>
        <Box flexShrink={0}>
          {state.signInStatus && !state.signIn && (
            <Text color={COLOR.muted} wrap="truncate">
              {plainLabel(state.signInStatus).slice(0, 32)} ·{" "}
            </Text>
          )}
          {activeModel && columns >= 52 && (
            <Text color={COLOR.muted} wrap="truncate">
              {plainLabel(activeModel)} ·{" "}
            </Text>
          )}
          <Text
            color={state.isStreaming ? COLOR.approvalText : COLOR.muted}
            wrap="truncate"
          >
            ● {status}
          </Text>
          {!state.signIn && latestTool && columns >= 40 && (
            <Text color={SPEAKER.tool.color}> · /tool {latestTool.number}</Text>
          )}
        </Box>
      </Box>
      {editingUrl && (
        <>
          <LineField
            line={url.field.line}
            placeholder="Portal URL"
            width={fieldWidth}
            maxRows={rows >= 15 ? 3 : 1}
          />
          {state.sessionId && rows >= 15 && (
            <Text dimColor wrap="truncate">
              Session {plainLabel(state.sessionId ?? "")}
            </Text>
          )}
        </>
      )}
      <Box
        ref={scroll.ref}
        flexDirection="column"
        flexGrow={1}
        overflow="hidden"
      >
        {!state.messages.length && state.description && (
          <Text dimColor>{transcriptText(state.description)}</Text>
        )}
        {scroll.rows.map((row, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: only the visible screen rows are rendered
          <Text key={index} color={row.color} bold={row.bold} wrap="truncate">
            {row.text || " "}
          </Text>
        ))}
      </Box>
      <Box ref={controlsRef} flexDirection="column" flexShrink={0}>
        {state.queue.length > 0 && (
          <Text color={COLOR.focusedBorder} wrap="truncate">
            Queued {state.queue.length} · /edit or /drop · #{state.queue[0]?.id}{" "}
            {plainLabel(state.queue[0]?.text ?? "")}
          </Text>
        )}
        {state.signIn && (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={COLOR.approvalBorder}
            paddingX={1}
          >
            <Text bold wrap="truncate">
              {state.signIn.additionalScope
                ? "Additional access requested"
                : "Portal sign-in"}{" "}
              · {plainLabel(state.signIn.resource)}
            </Text>
            {state.signIn.reason && (
              <Text>Agent says “{plainLabel(state.signIn.reason)}”</Text>
            )}
            {state.signIn.additionalScope && (
              <Text bold color={COLOR.approvalText}>
                New access · {plainLabel(state.signIn.additionalScope)}
              </Text>
            )}
            <Text>Requested access · {plainLabel(state.signIn.scope)}</Text>
            <Text>
              {state.signIn.waiting
                ? "Finish sign-in in your browser"
                : state.signIn.additionalScope
                  ? "/signin to review permissions in your browser"
                  : "/signin to open your browser"}{" "}
              · /skip or Esc to decline
            </Text>
          </Box>
        )}
        <ApprovalBanner pending={banner.pending} note={banner.note} />
        {sceneHint && <Text color={COLOR.approvalText}>{sceneHint}</Text>}
        {commandNote && (
          <Text color={COLOR.approvalText}>{plainLabel(commandNote)}</Text>
        )}
        <CompletionMenu picker={picker} height={rows} />
      </Box>
      {!editingUrl && (
        <LineField
          line={prompt.line}
          placeholder={renderPromptPlaceholder(state)}
          width={fieldWidth}
          maxRows={draftRows}
        />
      )}
      <Text dimColor wrap="truncate-end">
        {quitHint || hints}
      </Text>
    </Box>
  );
}

interface ApprovalBannerProps {
  pending: ApprovalView[];
  note: string;
}

/** The pending-approval box; renders nothing while no approval is pending. */
function ApprovalBanner({ pending, note }: ApprovalBannerProps) {
  if (pending.length === 0)
    return note ? <Text color={COLOR.approvalText}>{note}</Text> : null;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      borderStyle="round"
      borderColor={COLOR.approvalBorder}
      paddingX={1}
    >
      <Text color={COLOR.muted}>mcp approval needed</Text>
      <Text color={COLOR.approvalText}>
        {renderApprovalBanner(pending)}
        {note ? `\n${plainLabel(note)}` : ""}
      </Text>
    </Box>
  );
}

export interface RenderChatUiOptions extends ChatAppProps {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

/** A mounted chat screen: wait for the user to leave it, or take it down. */
export interface ChatUiHandle {
  waitUntilExit(): Promise<void>;
  unmount(): void;
}

/**
 * Mounts the chat screen on the terminal's alternate screen, so the user's
 * scrollback is untouched and restored on exit. Console output is not
 * patched: nothing in the chat path logs, and a patched console would hide a
 * genuine crash message.
 */
export function renderChatUi(options: RenderChatUiOptions): ChatUiHandle {
  const { stdin, stdout, ...props } = options;
  const instance = render(<ChatApp {...props} />, {
    stdin,
    stdout,
    // Handle decoded Ctrl+C in useInput. Ink's built-in exit only sees raw ETX
    // and suppresses the decoded Kitty chord before our handler receives it.
    exitOnCtrlC: false,
    patchConsole: false,
    alternateScreen: true,
    // Use the same keyboard mode as the scene viewer. Ink restores it on exit.
    kittyKeyboard: {
      mode: "enabled",
      flags: ["disambiguateEscapeCodes", "reportEventTypes"],
    },
    // Ink turns live rendering off when it detects a CI environment (it then
    // writes one final frame at unmount), even on a real TTY. The caller has
    // already required a TTY on both streams, so a CI variable in the
    // environment must not blank the screen: the PTY integration test runs
    // under CI=true, and so does a developer's shell inside a CI debug session.
    interactive: true,
  });
  return {
    waitUntilExit: async () => {
      await instance.waitUntilExit();
    },
    unmount: () => instance.unmount(),
  };
}
