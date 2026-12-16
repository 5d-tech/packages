// The canonical model types and the capabilities an agent can require of each,
// kept in a dependency-free leaf module so every consumer shares one definition.
//
// This is the single source of truth for both lists. It lives apart from
// `manifest.ts` (which pulls in zod) and the package's main entry (which pulls
// in node-only packing/signing code) so browser consumers — the web create
// form — can import just these constants via the
// `@axe-protocol/core/model-capabilities` subpath without dragging those deps
// into the bundle. The backend imports them through the main entry, which
// re-exports them.
//
// A manifest's `runtime.model` names one model slot per alias, and each slot
// has a type. `llm`
// is a text model served on `/chat/completions`; `systemone` is a typed-decision
// model (Jev from TypeSafe AI) served on `/systemone`; `image` is an image
// model served on `/images/generations` and, with the `edit` capability, on
// `/images/edits` (axe/specs/ModelBroker.md, "Image routes"); `speech` is a
// text-to-speech model served on `/audio/speech` ("The speech route").

/** The model types a manifest alias can declare. `llm` is the default. */
export const MODEL_TYPES = ["llm", "systemone", "image", "speech"] as const;

/** One model type; a member of {@link MODEL_TYPES}. */
export type ModelType = (typeof MODEL_TYPES)[number];

/**
 * The capabilities an agent can declare it REQUIRES from the `llm` model the
 * platform serves it. These are hard requirements: the platform must select a
 * model that provides every declared capability, or refuse to launch the
 * agent. `tool_use` additionally drives the harness's native tool-calling
 * mode; `vision` and `long_context` currently only constrain model selection.
 *
 * Named without a type prefix because every consumer that predates model
 * types (the model catalog, the create form, the wire) means `llm`.
 */
export const MODEL_CAPABILITIES = [
  "tool_use",
  "vision",
  "long_context",
  "audio_input",
  "file_input",
] as const;

/** One required `llm` capability; a member of {@link MODEL_CAPABILITIES}. */
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/** Media a typed decision model can read in its state. */
export const SYSTEMONE_CAPABILITIES = [
  "vision",
  "audio_input",
  "video_input",
  "file_input",
] as const;
/** One input a SystemOne alias can require. */
export type SystemOneCapability = (typeof SYSTEMONE_CAPABILITIES)[number];

/**
 * The capabilities an `image` alias can require. `edit` means the model also
 * takes input images, on `/images/edits`.
 */
export const IMAGE_CAPABILITIES = ["edit"] as const;

/** One required `image` capability; a member of {@link IMAGE_CAPABILITIES}. */
export type ImageCapability = (typeof IMAGE_CAPABILITIES)[number];

/**
 * The capabilities a `speech` alias can require. `instructions` means the
 * model takes a style prompt in plain language. `timestamps` means it can
 * return the time of each word with the audio.
 */
export const SPEECH_CAPABILITIES = ["instructions", "timestamps"] as const;

/** One required `speech` capability; a member of {@link SPEECH_CAPABILITIES}. */
export type SpeechCapability = (typeof SPEECH_CAPABILITIES)[number];

/** The capabilities each model type accepts, keyed by type. */
export const MODEL_CAPABILITIES_BY_TYPE = {
  llm: MODEL_CAPABILITIES,
  systemone: SYSTEMONE_CAPABILITIES,
  image: IMAGE_CAPABILITIES,
  speech: SPEECH_CAPABILITIES,
} as const satisfies Record<ModelType, readonly string[]>;
