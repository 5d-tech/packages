// Portable chat request schema: the broker and rt://info use the same validation contract.
import type { JsonRecord } from "./contracts";

/** Creates a bounded OpenAI chat schema for one pinned alias. */
export function chatRequestSchema(
  alias: string,
  capabilities: readonly string[] = [],
): JsonRecord {
  const tokenLimit = { type: "integer", minimum: 1, maximum: 32768 };
  const effort = {
    type: "string",
    enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
  };
  const text = {
    type: "object",
    required: ["type", "text"],
    properties: { type: { const: "text" }, text: { type: "string" } },
    additionalProperties: false,
  };
  const parts: JsonRecord[] = [text];
  if (capabilities.includes("vision"))
    parts.push({
      type: "object",
      required: ["type", "image_url"],
      additionalProperties: false,
      properties: {
        type: { const: "image_url" },
        image_url: {
          type: "object",
          required: ["url"],
          additionalProperties: false,
          properties: {
            url: {
              type: "string",
              pattern:
                "^data:image/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$",
            },
            detail: { type: "string", enum: ["auto", "low", "high"] },
          },
        },
      },
    });
  if (capabilities.includes("audio_input"))
    parts.push({
      type: "object",
      required: ["type", "input_audio"],
      properties: {
        type: { const: "input_audio" },
        input_audio: {
          type: "object",
          required: ["data", "format"],
          properties: {
            data: { type: "string", pattern: "^[A-Za-z0-9+/]+={0,2}$" },
            format: { enum: ["wav", "mp3"] },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    });
  if (capabilities.includes("file_input"))
    parts.push({
      type: "object",
      required: ["type", "file"],
      properties: {
        type: { const: "file" },
        file: {
          type: "object",
          required: ["file_data"],
          properties: {
            filename: { type: "string" },
            file_data: {
              type: "string",
              pattern: "^data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/]+={0,2}$",
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    });
  const messages = ["system", "developer", "user", "assistant", "tool"].map(
    (role): JsonRecord => {
      const properties: JsonRecord = {
        role: { const: role },
        content: {
          anyOf: [
            { type: "string" },
            {
              type: "array",
              minItems: 1,
              items: { anyOf: role === "user" ? parts : [text] },
            },
            ...(role === "assistant" ? [{ type: "null" }] : []),
          ],
        },
      };
      if (role === "tool")
        properties.tool_call_id = { type: "string", minLength: 1 };
      return {
        type: "object",
        required: [
          "role",
          "content",
          ...(role === "tool" ? ["tool_call_id"] : []),
        ],
        additionalProperties: true,
        properties,
      };
    },
  );
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["model", "messages"],
    additionalProperties: true,
    properties: {
      model: { type: "string", const: alias },
      messages: {
        type: "array",
        minItems: 1,
        maxItems: 10000,
        items: { anyOf: messages },
      },
      stream: { type: "boolean" },
      stream_options: {
        type: "object",
        properties: { include_usage: { type: "boolean" } },
        additionalProperties: false,
      },
      tools: {
        type: "array",
        maxItems: 256,
        items: { type: "object", additionalProperties: true },
      },
      tool_choice: {
        anyOf: [
          { type: "string", enum: ["none", "auto", "required"] },
          { type: "object", additionalProperties: true },
        ],
      },
      parallel_tool_calls: { type: "boolean" },
      max_tokens: tokenLimit,
      max_completion_tokens: tokenLimit,
      temperature: { type: "number", minimum: 0, maximum: 2 },
      top_p: { type: "number", minimum: 0, maximum: 1 },
      stop: {
        anyOf: [
          { type: "string" },
          {
            type: "array",
            minItems: 1,
            maxItems: 4,
            items: { type: "string" },
          },
        ],
      },
      seed: { type: "integer" },
      reasoning_effort: effort,
      reasoning: {
        type: "object",
        additionalProperties: false,
        properties: {
          effort,
          max_tokens: tokenLimit,
          exclude: { type: "boolean" },
          enabled: { type: "boolean" },
        },
      },
      response_format: { type: "object", additionalProperties: true },
      presence_penalty: { type: "number", minimum: -2, maximum: 2 },
      frequency_penalty: { type: "number", minimum: -2, maximum: 2 },
      logit_bias: {
        type: "object",
        additionalProperties: { type: "number", minimum: -100, maximum: 100 },
      },
      logprobs: { type: "boolean" },
      top_logprobs: { type: "integer", minimum: 0, maximum: 20 },
      n: { type: "integer", minimum: 1, maximum: 8 },
      user: { type: "string", maxLength: 256 },
    },
  };
}
