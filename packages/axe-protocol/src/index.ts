// Public API for `@axe-protocol/core`.
//
// This package owns the `.axe` bundle file format: zip writer/reader, lockfile
// schema, and the streaming integrity checker (`validateBundle`). Consumer apps
// (`aex` in cli, and the agrt guest runtime) re-use these primitives instead of duplicating them.
//
// Signing / signature verification are deliberately NOT part of the current
// surface — bundles are unsigned and integrity is a checksum-against-lockfile
// check (not tamper-evidence). Publisher-identity signing is a separate future
// project that will reintroduce that layer.

export {
  type BundleEntry,
  type LazyBundleEntry,
  type PackResult,
  type PackSink,
  packBundle,
  packBundleTo,
  type StreamedBundleEntry,
  StreamedEntryChangedError,
} from "./bundle/pack";
export {
  assertFilesKeepReferences,
  type PackedDirectory,
  packDirectory,
} from "./bundle/pack-directory";
export {
  EntryContentMismatchError,
  type ExpectedEntryContent,
  entryChunks,
  fileSource,
  isPathSafe,
  memorySource,
  type RandomAccessSource,
  readDirectory,
  readEntryData,
  streamEntryData,
  ZIP_ENTRY_MODE_EXECUTABLE,
  ZIP_ENTRY_MODE_FILE,
  type ZipDirectory,
  type ZipEntry,
  type ZipEntryMode,
  ZipError,
  type ZipErrorCode,
} from "./bundle/reader";
export {
  BUNDLE_SKILLS_ROOTS,
  type BundleSkill,
  BundleSkillSchema,
  carriedSkillEntries,
  importedSkillEntries,
  listBundleSkills,
  SKILL_SOURCES_PATH,
  skillSourcesEntry,
} from "./bundle/skills";
export {
  type BundleIssue,
  type BundleIssueCode,
  type ValidateBundleOptions,
  type ValidateBundleResult,
  validateBundle,
} from "./bundle/validate";
export {
  AGENT_FILE_EXTENSION,
  agentFileName,
  EXCLUDED_FROM_LOCK,
  LOCKFILE_VERSION,
  RESERVED_FILES,
} from "./layout";
export {
  BUNDLE_LIMITS,
  type BundleLimits,
  MAX_BUNDLE_ENTRIES,
  MAX_COMPRESSED_BUNDLE_BYTES,
  MAX_LOCKFILE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_PATH_LENGTH,
  MAX_TOTAL_DECOMPRESSED_BYTES,
} from "./limits";
export {
  type CompiledFilesPattern,
  compileFilesFilter,
  type FilesFilter,
  type FilesMatch,
} from "./lock/files-filter";
export { compileGlob, type GlobMatcher } from "./lock/glob";
export {
  buildLockfile,
  hashBytes,
  hashFile,
  type Lockfile,
  type LockfileBundleMeta,
  type LockfileFile,
  parseLockfile,
  serializeLockfile,
} from "./lock/lockfile";
export {
  type FileEntry,
  sortByPath,
  type WalkBundleOptions,
  type WalkBundleResult,
  type WalkDecision,
  type WalkDecisionKind,
  walkBundle,
  walkBundleWithDecisions,
} from "./lock/walker";
export {
  type AgentManifest,
  type AgentManifestInput,
  AgentManifestSchema,
  type AgentMcpRequirement,
  AgentMcpRequirementSchema,
  type AgentMcpRequirements,
  AgentMcpRequirementsSchema,
  DEFAULT_MODEL_ALIAS,
  defaultModelSlot,
  type ImageModelSlot,
  invalidDocumentationReason,
  invalidFilesPatternReason,
  invalidRepoReason,
  isEnvVarName,
  isSemVer,
  LegacyManifestMarkerSchema,
  type LlmModelSlot,
  MANIFEST_ENV_TARGETS,
  MANIFEST_LIMITS,
  MANIFEST_PROTOCOLS,
  MODEL_ALIAS_PATTERN,
  type ModelAliases,
  type ModelBlockInput,
  ModelBlockSchema,
  type ModelSlot,
  type ModelSlotInput,
  manifestWarnings,
  modelAliasesOfType,
  modelSlotToInput,
  nonDefaultModelAliases,
  normalizeManifestMcpUrls,
  parseManifest,
  REMOVED_VISUALS_KEYS,
  RESERVED_MODEL_ALIASES,
  RETIRED_NETWORK_LIST_WARNING,
  removedVisualsWarning,
  SPEECH_LANGUAGE_PATTERN,
  type SpeechModelSlot,
  type SystemOneModelSlot,
  stdioMcpWarning,
  summaryLengthError,
} from "./manifest";
export { normalizeMcpHttpUrl } from "./mcp-url";
export {
  IMAGE_CAPABILITIES,
  type ImageCapability,
  MODEL_CAPABILITIES,
  MODEL_CAPABILITIES_BY_TYPE,
  MODEL_TYPES,
  type ModelCapability,
  type ModelType,
  SPEECH_CAPABILITIES,
  type SpeechCapability,
  SYSTEMONE_CAPABILITIES,
  type SystemOneCapability,
} from "./model-capabilities";
export {
  isRequestSchema,
  REQUEST_SCHEMA_DIALECT,
  REQUEST_SCHEMA_KEYWORDS,
  REQUEST_SCHEMA_TYPES,
  type RequestSchema,
  type RequestSchemaNode,
  requestSchemaProblems,
} from "./request-schema";
export {
  AGRT_VERSION,
  GUEST_ENV_OPTIONAL,
  GUEST_ENV_REQUIRED,
  PIC_VERSION,
} from "./runtime-env";
export {
  parseSkillFrontmatter,
  type SkillFrontmatter,
} from "./skill-frontmatter";
export {
  parseSkillMetadata,
  SKILL_LIMITS,
  type SkillFile,
  SkillImportError,
  type SkillSnapshot,
  SkillSnapshotSchema,
  type SkillSource,
  SkillSourceSchema,
} from "./skills";
export { type UnpackedBundle, unpackBundle } from "./unpack";
