// A scene kit as a module of a Pi agent: the core (`createSceneKit` in
// src/scene-app.ts) wired into `createAxeAgent`, plus what only a model
// needs: the scene's contract as a section of the system prompt, the notes
// before each input, the asks as the model reads them, and the calls marked
// `tool: true` as tools.

import {
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createSceneKit,
  type SceneKitOptions,
  sceneModelText,
  toJson,
} from "../scene-app.ts";
import type { AxeModule } from "./agent.ts";

export type SceneAppOptions = SceneKitOptions & {
  /** Module name. Default `scene-app`. */
  name?: string;
};

const toolName = (call: string) => call.replace(/[^A-Za-z0-9_-]/gu, "_");

/** A scene app as a module (see the file comment). */
export function sceneApp(options: SceneAppOptions): AxeModule {
  const kit = createSceneKit(options);
  const modelText = sceneModelText(options);

  const tools = (sessionId: string): ToolDefinition[] =>
    Object.entries(options.calls ?? {}).flatMap(([name, call]) => {
      if (!("run" in call) || !call.tool) return [];
      return [
        defineTool({
          name: toolName(name),
          label: name,
          description: `${call.description ?? name} (The scene's \`${name}\`; use it when the scene is not shown.)`,
          parameters: call.args ?? { type: "object", properties: {} },
          execute: async (_toolCallId, params) => {
            const value = await kit.runTool(sessionId, name, toJson(params));
            return {
              content: [{ type: "text", text: JSON.stringify(value) }],
              details: undefined,
            };
          },
        }),
      ];
    });

  const module: AxeModule = {
    name: options.name ?? "scene-app",
    opening: (ctx) => kit.install(ctx),
    sceneCalls: kit.sceneCalls,
    beforeTurn: (ctx) => kit.beforeTurn(ctx),
    inputNotes: kit.inputNotes,
    session: (request) => ({
      tools: tools(request.ctx.sessionId),
      extensions: [
        {
          name: "scene-app",
          factory: (pi: ExtensionAPI) => {
            pi.on("before_agent_start", (event) => {
              event.systemPromptOptions.sections.scene_app = modelText;
            });
          },
        },
      ],
    }),
    sessionLoaded: (sessionId, history) =>
      kit.sessionLoaded(sessionId, history),
    sessionClosed: (sessionId) => kit.sessionClosed(sessionId),
    attach: (server) => kit.attach(server),
  };
  if (Object.keys(options.asks ?? {}).length > 0)
    module.customInput = kit.askText;
  return module;
}
