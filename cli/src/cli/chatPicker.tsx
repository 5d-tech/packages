// The chat composer's contextual command and agent-file picker.
import { Box, Text } from "ink";
import { useEffect, useMemo, useState } from "react";
import type { ChatSessionController, ChatSessionState } from "./chat";
import { plainLabel } from "./chatActivity";
import {
  type ChatFile,
  type Choice,
  completeChoice,
  completionToken,
  fileChoices,
} from "./chatCompletion";
import type { LineState } from "./chatInput";
import { cliErrorMessage } from "./rpcClient";

/** Fetch once per mention, invalidating on session changes and published file events. */
export function useChatPicker(
  line: LineState,
  focused: boolean,
  commands: Choice[],
  controller: ChatSessionController,
  state: ChatSessionState,
) {
  const token = focused ? completionToken(line) : undefined;
  const [hidden, setHidden] = useState<LineState>();
  const [selection, setSelection] = useState<{
    line: LineState;
    value: string;
  }>();
  const [files, setFiles] = useState<{
    url: string;
    sessionId: string;
    entries: ChatFile[];
  }>();
  const [fileHint, setFileHint] = useState("");
  const active = Boolean(token && hidden !== line);
  const listing = active && token?.kind === "file";
  const { url, sessionId, fileRevision } = state;
  // biome-ignore lint/correctness/useExhaustiveDependencies: published file changes invalidate the list
  useEffect(() => {
    if (!listing || !sessionId) return;
    let current = true;
    setFiles(undefined);
    setFileHint("Finding files…");
    void controller.completeFiles().then(
      (result) => {
        if (current) {
          setFiles({ url, sessionId, entries: result });
          setFileHint("");
        }
      },
      (error) => {
        if (current)
          setFileHint(
            `File list unavailable · ${plainLabel(cliErrorMessage(error))}`,
          );
      },
    );
    return () => {
      current = false;
    };
  }, [controller, listing, url, sessionId, fileRevision]);
  const query = token?.query ?? "";
  const range = token?.range ?? "";
  const matches = useMemo(
    () =>
      listing && files?.url === url && files.sessionId === sessionId
        ? fileChoices(files.entries, { query, range })
        : [],
    [listing, files, url, sessionId, query, range],
  );
  const options = !active
    ? []
    : listing
      ? matches
      : commands.filter((c) => c.value.startsWith(query));
  const selected = selection?.line === line ? selection.value : line.value;
  const index = Math.max(
    0,
    options.findIndex((option) => option.value === selected),
  );
  return {
    active,
    options,
    index,
    hint: listing ? fileHint || "No matching files" : "No matching commands",
    move: (direction: number) => {
      if (!options.length) return;
      const next =
        options[(index + direction + options.length) % options.length];
      if (next) setSelection({ line, value: next.value });
    },
    dismiss: () => setHidden(line),
    complete: () => {
      const choice = options[index];
      if (!choice || !token) return;
      const next = completeChoice(line, token, choice);
      setHidden(next);
      return next;
    },
  };
}

/** Windows the list around the selected entry on short or narrow terminals. */
export function CompletionMenu({
  picker,
  height,
}: {
  picker: ReturnType<typeof useChatPicker>;
  height: number;
}) {
  if (!picker.active) return null;
  const count = Math.max(1, Math.min(6, Math.floor(height / 4)));
  const start = Math.max(0, picker.index - count + 1);
  return (
    <Box flexDirection="column" flexShrink={0}>
      {picker.options.slice(start, start + count).map((option, i) => (
        <Text
          key={option.value}
          wrap="truncate"
          inverse={i + start === picker.index}
        >
          {i + start === picker.index ? "› " : "  "}
          {plainLabel(option.value)}{" "}
          <Text dimColor>{plainLabel(option.detail)}</Text>
        </Text>
      ))}
      {!picker.options.length && (
        <Text dimColor wrap="truncate">
          {picker.hint}
        </Text>
      )}
    </Box>
  );
}
