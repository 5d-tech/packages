// System One's typed-question contract, served by OpenRouter's Decisions API.
import type { JsonRecord, ModelDescriptor } from "./contracts";

/** Publishes the existing SystemOne wire contract without substituting chat inference. */
export function systemOneDescriptor(
  id: string,
  contextWindow?: number,
  inputModalities: readonly string[] = [],
): ModelDescriptor {
  const media = [
    { modality: "image", capability: "vision", schema: mediaSchemas.image_url },
    {
      modality: "audio",
      capability: "audio_input",
      schema: mediaSchemas.input_audio,
    },
    {
      modality: "video",
      capability: "video_input",
      schema: mediaSchemas.video_url,
    },
    { modality: "file", capability: "file_input", schema: mediaSchemas.file },
  ].filter((entry) => inputModalities.includes(entry.modality));
  const questions = ["noul", "choice", "score"].map((type): JsonRecord => {
    const properties: JsonRecord = {
      type: { const: type },
      instructions: { type: "string", minLength: 1 },
    };
    if (type === "choice")
      properties.criteria = {
        type: "object",
        minProperties: 2,
        maxProperties: 255,
        additionalProperties: { type: "string" },
      };
    if (type === "score")
      properties.criteria = {
        type: "array",
        minItems: 2,
        maxItems: 10,
        items: { type: "string" },
      };
    return {
      type: "object",
      additionalProperties: true,
      properties,
      required:
        type === "noul"
          ? ["type", "instructions"]
          : ["type", "instructions", "criteria"],
    };
  });
  return {
    id,
    type: "systemone",
    capabilities: media.map((entry) => entry.capability),
    contextWindow,
    requestSchemas: {
      systemone: {
        type: "object",
        required: ["model", "state", "questions"],
        additionalProperties: true,
        properties: {
          model: { type: "string" },
          state: {
            items: {
              anyOf: [
                {
                  properties: {
                    type: {
                      pattern: "^(?!(image_url|input_audio|video_url|file)$)",
                    },
                  },
                },
                ...media.map((entry) => entry.schema),
              ],
            },
          },
          questions: {
            type: "object",
            minProperties: 1,
            additionalProperties: { anyOf: questions },
          },
        },
      },
    },
  };
}

const mediaSchemas = {
  image_url: {
    type: "object",
    required: ["type", "image_url"],
    properties: {
      type: {
        const: "image_url",
      },
      image_url: {
        type: "object",
        required: ["url"],
        properties: {
          url: {
            type: "string",
            pattern: "^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$",
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  input_audio: {
    type: "object",
    required: ["type", "input_audio"],
    properties: {
      type: {
        const: "input_audio",
      },
      input_audio: {
        type: "object",
        required: ["data", "format"],
        properties: {
          data: {
            type: "string",
            pattern: "^[A-Za-z0-9+/]+={0,2}$",
          },
          format: {
            enum: ["wav", "mp3"],
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  video_url: {
    type: "object",
    required: ["type", "video_url"],
    properties: {
      type: {
        const: "video_url",
      },
      video_url: {
        type: "object",
        required: ["url"],
        properties: {
          url: {
            type: "string",
            pattern: "^data:video/mp4;base64,[A-Za-z0-9+/]+={0,2}$",
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  file: {
    type: "object",
    required: ["type", "file"],
    properties: {
      type: {
        const: "file",
      },
      file: {
        type: "object",
        required: ["file_data"],
        properties: {
          file_data: {
            type: "string",
            pattern: "^data:application/pdf;base64,[A-Za-z0-9+/]+={0,2}$",
          },
          filename: {
            type: "string",
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
} satisfies Record<string, JsonRecord>;
