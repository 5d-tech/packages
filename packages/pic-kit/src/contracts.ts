// Public host component contracts; implementations never receive agent-selected identity.
import type { z } from "zod";

export type Json = z.core.util.JSONType;
export type JsonRecord = { [key: string]: Json };

/** Trusted scope resolved by the host from its run credential. */
export interface RunIdentity {
  ownerId: string;
  agentId: string;
  conversationId: string;
  runId: string;
}

export type MemoryReadScope =
  | { ownerId: string; visibility: "owned"; agentId: string }
  | { ownerId: string; visibility: "shared" };
export interface MemoryWriteScope {
  ownerId: string;
  agentId: string;
}
export interface MemoryRecord {
  id: string;
  content: string;
  occurredAt: string;
  sourceAgentId?: string;
}
export interface CallContext {
  signal: AbortSignal;
  requestId: string;
  /** Trusted host decisions, never copied from agent input. */
  allowFetchHost?: (host: string) => Promise<boolean>;
  approvedState?: JsonRecord;
}
export interface MemoryPageRequest {
  order: "newest_first" | "oldest_first";
  limit: number;
  since?: string;
  until?: string;
  cursor?: string;
}
export interface MemoryPage {
  memories: MemoryRecord[];
  nextCursor?: string;
}
/** A successful capture must be visible on the next read; cursors carry no authority. */
export interface MemoryBackend {
  capture(
    context: CallContext,
    scope: MemoryWriteScope,
    input: Omit<MemoryRecord, "sourceAgentId">,
  ): Promise<MemoryRecord>;
  search(
    context: CallContext,
    scope: MemoryReadScope,
    input: { query: string; limit: number },
  ): Promise<MemoryPage>;
  list(
    context: CallContext,
    scope: MemoryReadScope,
    input: MemoryPageRequest,
  ): Promise<MemoryPage>;
}
/** Synthesis receives only matches already filtered to the current grant. */
export interface MemorySynthesizer {
  synthesize(
    context: CallContext,
    query: string,
    memories: readonly MemoryRecord[],
  ): Promise<{ answer: string; citations: string[] }>;
}
/** Resolves a single secret. A provider receives no credential administration methods. */
export interface CredentialResolver {
  resolve(): Promise<string>;
  /** Optional OAuth refresh after this exact access token was rejected. */
  refresh?(rejectedToken: string): Promise<string>;
}
export interface CredentialMetadata {
  reference: string;
  version: string;
  updatedAt: string;
}
/** Compare-and-set prevents concurrent refreshes from replacing newer credentials. */
export interface CredentialStore {
  list(): Promise<CredentialMetadata[]>;
  read(
    reference: string,
  ): Promise<{ secret: string; metadata: CredentialMetadata } | undefined>;
  write(
    reference: string,
    secret: string,
    expectedVersion: string | null,
  ): Promise<CredentialMetadata>;
  remove(reference: string, expectedVersion: string): Promise<void>;
  bind(reference: string): CredentialResolver;
}
export interface ModelDescriptor {
  id: string;
  name?: string;
  /** USD per million input/output tokens, when the catalog advertises both. */
  pricing?: { input: number; output: number };
  type: "llm" | "image" | "speech" | "systemone";
  capabilities: string[];
  languages?: string[];
  voices?: { id: string; name?: string; languages?: string[] }[];
  contextWindow?: number;
  requestSchemas?: { [route: string]: JsonRecord };
}
/** Provider requests use pinned model ids, never arbitrary agent-selected endpoints. */
export interface ModelProvider {
  /** Suggest a model from the current filtered catalog. The person still chooses. */
  recommend?(
    models: readonly ModelDescriptor[],
    purpose: "default" | "maintenance",
  ): string | undefined;
  catalog(
    context: CallContext,
    requested?: ReadonlySet<ModelDescriptor["type"]>,
  ): Promise<ModelDescriptor[]>;
  request(
    context: CallContext,
    route: string,
    body: JsonRecord,
  ): Promise<Response>;
}
export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
      size?: number;
    }
  | {
      type: "resource";
      resource: {
        uri: string;
        mimeType?: string;
        text?: string;
        blob?: string;
      };
    };
export interface ToolResult {
  content: ToolContent[];
  structuredContent?: JsonRecord;
  isError?: boolean;
}
/** Domain adapters may expose tools through a standard, grant-gated component. */
export interface RuntimeTool {
  name: string;
  description: string;
  inputSchema: JsonRecord;
  grant: string | null;
  approval?: "always" | "fetch-host";
  allowWhileRequestable?: boolean;
  prepare?(
    context: CallContext,
    identity: RunIdentity,
    arguments_: JsonRecord,
  ): Promise<
    { state: JsonRecord; facts: JsonRecord } | { outcome: ToolResult }
  >;
  outputSchema?: JsonRecord;
  metadata?: JsonRecord;
  execute(
    context: CallContext,
    identity: RunIdentity,
    arguments_: JsonRecord,
  ): Promise<ToolResult>;
}
export interface RuntimeResource {
  uri: string;
  name: string;
  description: string;
  grant: string;
  read(context: CallContext, identity: RunIdentity): Promise<JsonRecord>;
}
/** A host capability package contributes tools/resources through the same authorization pipeline. */
export interface RuntimeComponent {
  tools?: readonly RuntimeTool[];
  resources?: readonly RuntimeResource[];
}
export interface SearchRequest {
  query: string;
  max_results: number;
  include_domains?: string[];
  exclude_domains?: string[];
  published_after?: string;
  published_before?: string;
}
export interface SearchHit {
  url: string;
  title?: string;
  publishedAt?: string;
  excerpts: string[];
}
export interface SearchProvider {
  search(context: CallContext, input: SearchRequest): Promise<SearchHit[]>;
}
export interface FetchProvider {
  fetch(context: CallContext, input: { url: string }): Promise<ToolResult>;
}
export interface UserSummaryProvider {
  read(
    context: CallContext,
    ownerId: string,
  ): Promise<{
    version: 1;
    summary: string | null;
    aspects: { [key: string]: string };
  }>;
}
export interface ConnectorProvider {
  tools(context: CallContext, identity: RunIdentity): Promise<RuntimeTool[]>;
}
export interface PaymentProvider {
  prepare(context: CallContext, input: JsonRecord): Promise<JsonRecord>;
  settle(
    context: CallContext,
    approvedChallenge: JsonRecord,
  ): Promise<ToolResult>;
}
export interface CompactionProvider {
  summarize(
    context: CallContext,
    validatedSource: JsonRecord,
  ): Promise<JsonRecord>;
}
export interface SessionLauncher {
  resume(
    context: CallContext,
    identity: RunIdentity,
    prompt: string,
    commandId: string,
  ): Promise<void>;
}
