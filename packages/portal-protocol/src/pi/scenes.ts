// HTML cards and scenes for a Pi agent: the tools `show_html`, `show_scene`,
// `update_scene` and `scene_view`. The names are the ones the SDK's scene
// input and decline messages tell the model to use.
//
// The descriptions are brief on purpose. How to write a card or build a
// scene is in the `scenes` skill (`bundle-skills/scenes` at the root of the
// protocols repository), which an agent ships in its bundle.

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  type Artifact,
  type ContentBlock,
  htmlBlock,
  MAX_HTML_BLOCK_BYTES,
  parseJsonText,
  parseSceneFileAccess,
  type SceneDefinition,
  type TurnOutputContext,
  type TurnResult,
} from "@portal-protocol/core/v1";
import { sceneFilesFromDirectory } from "@portal-protocol/core/v1/node";
import { openFileInside } from "./file-tools.ts";

/** The tools that take a whole document as input. Their `html` is left out
 * of the tool-call event, so the log does not carry it twice. */
export const HTML_INPUT_TOOLS: ReadonlySet<string> = new Set([
  "show_html",
  "show_scene",
]);

/**
 * What a session's scene tools reach: the turn that is running, and the
 * scene that is installed. One per Portal session.
 */
export class SceneSlot {
  /** Set while a turn runs; the tools refuse to work outside a turn. */
  turn: TurnOutputContext | undefined;
  /** What the running turn's tools set for its `turnEnd`: a stop reason
   * (`decline`, `skip_turn`) and artifacts (`attach_file`). Cleared when a
   * turn starts. */
  outcome: TurnOutcome = { artifacts: [] };
  /** Blocks to add after the text of the message that is ending (files
   * the message names by path). Taken by the turn at the message's end. */
  messageBlocks: ContentBlock[] = [];
  /** The SHA-256 of each card the running turn has shown: one markup is
   * shown once a turn, and a turn shows at most `MAX_TURN_CARDS`. */
  cards = new Set<string>();

  /** Marks the running turn as stopped on purpose (a budget, say). Call
   * it before aborting Pi: the abort then ends the turn normally. */
  stopTurn(): void {
    this.outcome.stopped = true;
  }

  /** Records a card for the running turn; throws for one shown already in
   * this turn, or past the limit. */
  addCard(markup: string): void {
    const digest = createHash("sha256").update(markup).digest("hex");
    if (this.cards.has(digest))
      throw new Error(
        "this exact markup is already on screen in this turn: change it before showing it again, or just answer",
      );
    if (this.cards.size >= MAX_TURN_CARDS)
      throw new Error(
        `this turn has shown ${MAX_TURN_CARDS} cards already, the most one turn may show`,
      );
    this.cards.add(digest);
  }
  /** The current installation, or undefined when none is shown. */
  sceneId: string | undefined;

  /** Starts from the scene the log left installed. `initial` is the scene
   * installed before `history` begins: a checkpoint's, after a cut seed. */
  constructor(history: readonly AgentEvent[], initial?: string) {
    this.sceneId = installedScene(history, initial);
  }

  /** The running turn; throws when there is none. */
  activeTurn(): TurnOutputContext {
    if (!this.turn) throw new Error("no turn is running");
    return this.turn;
  }

  /** The current scene id; throws when no scene is installed. */
  activeScene(): string {
    if (!this.sceneId)
      throw new Error("no scene is installed; show one with show_scene");
    return this.sceneId;
  }
}

/** The most cards one turn may show, from `show_html` and fenced blocks. */
export const MAX_TURN_CARDS = 8;

/** The parts of a turn's `turnEnd` that its tools set. */
export type TurnOutcome = {
  stopReason?: TurnResult["stopReason"];
  artifacts: Artifact[];
  /** Set by `SceneSlot.stopTurn`: the turn was stopped on purpose, so the
   * abort that follows ends it normally, not as a failure. */
  stopped?: boolean;
};

/** The markup in the workspace file `given`: a path inside `cwd`, or its
 * absolute path. Throws for a file outside the workspace, or one that is
 * not a regular file. */
async function markupFrom(cwd: string, given: string): Promise<string> {
  const file = resolve(cwd, given);
  const handle = await openFileInside(cwd, file);
  if (handle === undefined)
    throw new Error(`${given} is not a file in your workspace (${cwd})`);
  try {
    // At most one byte more than a card may have: enough to refuse it. A
    // read may return less than asked before the end of the file.
    const buffer = Buffer.alloc(MAX_HTML_BLOCK_BYTES + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        buffer.length - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The scene installed at the end of `history`: the last one set and not
 * removed or rejected since. */
function installedScene(
  history: readonly AgentEvent[],
  initial: string | undefined,
): string | undefined {
  let sceneId = initial;
  for (const event of history) {
    const payload = event.payload;
    if (payload.type === "setScene") sceneId = payload.sceneId;
    else if (payload.type === "removeScene" && payload.sceneId === sceneId)
      sceneId = undefined;
    else if (
      payload.type === "echoCommand" &&
      payload.command.type === "sceneRejected" &&
      payload.command.sceneId === sceneId
    )
      sceneId = undefined;
  }
  return sceneId;
}

/** A tool result with one line of text for the model. */
function said(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

const View = Type.Union([Type.Literal("scene"), Type.Literal("chat")], {
  description: "`scene` shows the scene; `chat` sets it aside.",
});

/** The scene and HTML card tools of one session. `cwd` resolves paths.
 * `files` is true for an agent with session files: `show_scene` then
 * publishes a folder's binary files and its large text files (above 64 KiB,
 * or the largest ones past 256 KiB of inline text) as session files of this
 * session. Without files, a folder holds text files only and sends all of
 * it inline. */
export function sceneTools(
  slot: SceneSlot,
  cwd: string,
  files = true,
): ToolDefinition[] {
  const showHtml = defineTool({
    name: "show_html",
    label: "Show HTML",
    description:
      "Show an HTML card in the chat: inert markup, no scripts, at most 500×500 and 64 KiB. Pass `html`, or `path` with a file in your workspace. See the scenes skill.",
    parameters: Type.Object({
      html: Type.Optional(
        Type.String({ description: "The card's markup, with inline CSS." }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            "A file in your workspace with the markup, instead of `html`.",
        }),
      ),
      title: Type.Optional(Type.String()),
      height: Type.Optional(
        Type.Number({ description: "Height in CSS px, at most 500." }),
      ),
    }),
    async execute(_id, params) {
      if ((params.html === undefined) === (params.path === undefined))
        throw new Error("give exactly one of `html` and `path`");
      const html = params.html ?? (await markupFrom(cwd, params.path ?? ""));
      const bytes = Buffer.byteLength(html, "utf8");
      if (bytes > MAX_HTML_BLOCK_BYTES)
        throw new Error(
          `the card is ${bytes} bytes; the limit is ${MAX_HTML_BLOCK_BYTES}`,
        );
      slot.addCard(html.trim());
      slot
        .activeTurn()
        .message()
        .end([
          htmlBlock(html, {
            title: params.title,
            height: params.height,
          }),
        ]);
      return said("The card is shown.");
    },
  });

  const showScene = defineTool({
    name: "show_scene",
    label: "Show scene",
    description:
      "Show an interactive scene: one HTML document (`html`), or a built web app folder with an index.html (`path`). `fileAccess` lets it read session files under folder prefixes at `files/<path>`. The person approves it before it loads. Replaces the current scene. See the scenes skill.",
    parameters: Type.Object({
      title: Type.String(),
      path: Type.Optional(
        Type.String({ description: "A folder with index.html." }),
      ),
      html: Type.Optional(Type.String({ description: "One whole document." })),
      view: Type.Optional(View),
      fileAccess: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'Folder prefixes of session files the scene may read at `files/<path>`, each ending in "/" (for example "renders/"). "uploads/" lets it read the person\'s uploads. At most 16.',
        }),
      ),
    }),
    async execute(_id, params) {
      const turn = slot.activeTurn();
      if ((params.path === undefined) === (params.html === undefined))
        throw new Error("give exactly one of `path` and `html`");
      const fileAccess =
        params.fileAccess === undefined
          ? undefined
          : parseSceneFileAccess(params.fileAccess);
      if (params.fileAccess !== undefined && fileAccess === undefined)
        throw new Error(
          '`fileAccess` takes at most 16 distinct folder prefixes, each a file path that ends in "/"; "uploads/" only as a whole',
        );
      const sceneId = turn.newSceneId();
      const fields: Pick<
        SceneDefinition,
        "sceneId" | "title" | "view" | "fileAccess"
      > = { sceneId, title: params.title, view: params.view };
      if (fileAccess !== undefined) fields.fileAccess = fileAccess;
      let scene: SceneDefinition;
      if (params.html !== undefined) {
        scene = { ...fields, html: params.html };
      } else {
        // Binary files (images, fonts, media) and large text files (the
        // entry included) become session files of this session, published
        // on each call, so each setScene names this session's versions. An
        // agent without files can show a folder of text files only, inline.
        const bundle = await sceneFilesFromDirectory(
          resolve(cwd, params.path ?? "."),
          files
            ? { publishFile: (path, bytes) => turn.publishFile(path, bytes) }
            : {},
        );
        if (!bundle["index.html"])
          throw new Error(`${params.path} has no index.html`);
        scene = { ...fields, entry: "index.html", files: bundle };
      }
      turn.setScene(scene);
      slot.sceneId = sceneId;
      return said(
        `Scene ${sceneId} is installed. The person approves it before it loads.`,
      );
    },
  });

  const updateScene = defineTool({
    name: "update_scene",
    label: "Update scene",
    description:
      "Send state to the current scene: it receives a `custom` event with this name and data.",
    parameters: Type.Object({
      name: Type.String(),
      data: Type.Unknown({ description: "Any JSON value." }),
    }),
    async execute(_id, params) {
      const turn = slot.activeTurn();
      const data = parseJsonText(JSON.stringify(params.data ?? null));
      if (data === undefined) throw new Error("`data` must be JSON");
      turn.custom(slot.activeScene(), params.name, data);
      return said("The scene has the update.");
    },
  });

  const sceneView = defineTool({
    name: "scene_view",
    label: "Scene view",
    description:
      "Show the current scene (`scene`) or set it aside and return to the chat (`chat`).",
    parameters: Type.Object({ view: View }),
    async execute(_id, params) {
      slot.activeTurn().setSceneView(slot.activeScene(), params.view);
      return said(
        params.view === "chat"
          ? "The scene is set aside."
          : "The scene is shown.",
      );
    },
  });

  const removeScene = defineTool({
    name: "remove_scene",
    label: "Remove scene",
    description:
      "Remove the current scene for good, when it is no longer needed. To only set it aside, use scene_view `chat`.",
    parameters: Type.Object({}),
    async execute() {
      const turn = slot.activeTurn();
      const sceneId = slot.activeScene();
      turn.removeScene(sceneId);
      slot.sceneId = undefined;
      return said(`Scene ${sceneId} is removed.`);
    },
  });

  return [showHtml, showScene, updateScene, sceneView, removeScene];
}
