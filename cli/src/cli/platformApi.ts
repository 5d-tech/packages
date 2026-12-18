// The Agency platform calls `aex` makes, as plain HTTP + JSON.
//
// Agency serves its app API with the Connect protocol. A Connect unary call is
// an ordinary HTTP request, so `aex` needs no generated client:
//
//   POST {platformUrl}/api/v1/rpc/silver.v1.AppService/{Method}
//   Content-Type: application/json
//   Authorization: Bearer <access token>     (authenticated calls only)
//
//   { ...request message in proto3 JSON... }
//
// A success is HTTP 200 with the response message in proto3 JSON. A failure
// is a non-200 status with `{ "code": "<connect code>", "message": "..." }`,
// plus any error metadata as response headers.
//
// This module is the only place that knows the JSON encoding. Callers work
// with the in-memory types below, which keep the protobuf conventions the
// platform's schema uses: lowerCamelCase fields, numeric enum values, `bigint`
// for 64-bit integers, `{ seconds, nanos }` timestamps, and `{ case, value }`
// for a oneof. The encoders and decoders translate to and from proto3 JSON:
// enum names as strings, 64-bit integers as decimal strings, timestamps as
// RFC 3339 strings, a oneof as whichever single field is set, and default
// values omitted (a missing field decodes to its default).
//
// Only the ten methods `aex` calls are here, and each response type keeps only
// the fields `aex` reads; proto3 JSON lets a reader ignore the rest. These
// APIs change rarely, and every change to them is additive.

import {
  isJsonObject,
  isJsonString,
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";

/** The service path every method is addressed under. */
const SERVICE_PATH = "silver.v1.AppService";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The Connect error codes, as they appear on the wire. */
export const Code = {
  Canceled: "canceled",
  Unknown: "unknown",
  InvalidArgument: "invalid_argument",
  DeadlineExceeded: "deadline_exceeded",
  NotFound: "not_found",
  AlreadyExists: "already_exists",
  PermissionDenied: "permission_denied",
  ResourceExhausted: "resource_exhausted",
  FailedPrecondition: "failed_precondition",
  Aborted: "aborted",
  OutOfRange: "out_of_range",
  Unimplemented: "unimplemented",
  Internal: "internal",
  Unavailable: "unavailable",
  DataLoss: "data_loss",
  Unauthenticated: "unauthenticated",
} as const;

/** One Connect error code. */
export type Code = (typeof Code)[keyof typeof Code];

const KNOWN_CODES: readonly Code[] = Object.values(Code);

/**
 * A failed platform call. `rawMessage` is the platform's own message;
 * `message` prefixes it with the code, as Connect clients do. `metadata`
 * holds the response headers, where the platform puts error metadata.
 */
export class PlatformError extends Error {
  readonly code: Code;
  readonly rawMessage: string;
  readonly metadata: Headers;

  constructor(
    rawMessage: string,
    code: Code,
    metadata: Headers = new Headers(),
  ) {
    super(`[${code}] ${rawMessage}`);
    this.name = "PlatformError";
    this.code = code;
    this.rawMessage = rawMessage;
    this.metadata = metadata;
  }
}

/**
 * The code a non-Connect HTTP failure maps to, from the Connect protocol's
 * HTTP-to-code table. Used when an error body carries no valid code (for
 * example, a proxy's HTML error page).
 */
function codeForHttpStatus(status: number): Code {
  switch (status) {
    case 400:
      return Code.Internal;
    case 401:
      return Code.Unauthenticated;
    case 403:
      return Code.PermissionDenied;
    case 404:
      return Code.Unimplemented;
    case 429:
    case 502:
    case 503:
    case 504:
      return Code.Unavailable;
    default:
      return Code.Unknown;
  }
}

/** Thrown by a decoder when a response does not match the expected types. */
function malformed(path: string): PlatformError {
  return new PlatformError(
    `the platform sent a malformed response (${path})`,
    Code.Internal,
  );
}

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

/** PublishStatus. */
export const PublishStatus = {
  UNSPECIFIED: 0,
  COMPLETE: 1,
  FAILED: 2,
  PENDING: 3,
  AWAITING_VERIFICATION: 4,
} as const;
export type PublishStatus = (typeof PublishStatus)[keyof typeof PublishStatus];

/** ConnectorGrantStatus. */
export const ConnectorGrantStatus = {
  UNSPECIFIED: 0,
  PENDING: 1,
  ACTIVE: 2,
  EXPIRED: 3,
  REVOKED: 4,
  ERROR: 5,
} as const;
export type ConnectorGrantStatus =
  (typeof ConnectorGrantStatus)[keyof typeof ConnectorGrantStatus];

/** RuntimeApprovalStatus. */
export const RuntimeApprovalStatus = {
  UNSPECIFIED: 0,
  PENDING: 1,
  APPROVED: 2,
  DENIED: 3,
  EXPIRED: 4,
  CONSUMED: 5,
} as const;
export type RuntimeApprovalStatus =
  (typeof RuntimeApprovalStatus)[keyof typeof RuntimeApprovalStatus];

/** RuntimeApprovalDecision. */
export const RuntimeApprovalDecision = {
  UNSPECIFIED: 0,
  APPROVE: 1,
  DENY: 2,
} as const;
export type RuntimeApprovalDecision =
  (typeof RuntimeApprovalDecision)[keyof typeof RuntimeApprovalDecision];

/** RuntimeApprovalKind. */
export const RuntimeApprovalKind = {
  UNSPECIFIED: 0,
  CONNECTOR: 1,
  PAY: 2,
  GRANT: 3,
  FETCH: 4,
} as const;
export type RuntimeApprovalKind =
  (typeof RuntimeApprovalKind)[keyof typeof RuntimeApprovalKind];

/** RuntimeGrantDuration. */
export const RuntimeGrantDuration = {
  UNSPECIFIED: 0,
  ONCE: 1,
  SESSION: 2,
  FOR_DURATION: 3,
  ALWAYS: 4,
} as const;
export type RuntimeGrantDuration =
  (typeof RuntimeGrantDuration)[keyof typeof RuntimeGrantDuration];

/** PermissionChoiceMode. */
export const PermissionChoiceMode = {
  UNSPECIFIED: 0,
  ALLOW_ONCE: 1,
  ALWAYS_ALLOW: 2,
} as const;
export type PermissionChoiceMode =
  (typeof PermissionChoiceMode)[keyof typeof PermissionChoiceMode];

/** ModelPinMode. */
export const ModelPinMode = {
  UNSPECIFIED: 0,
  MANUAL: 1,
  AUTOMATIC: 2,
} as const;
export type ModelPinMode = (typeof ModelPinMode)[keyof typeof ModelPinMode];

/** RuntimeMemoryPermission. Values 1-5 are retired. */
export const RuntimeMemoryPermission = {
  UNSPECIFIED: 0,
  OWNED: 6,
  SHARED: 7,
} as const;
export type RuntimeMemoryPermission =
  (typeof RuntimeMemoryPermission)[keyof typeof RuntimeMemoryPermission];

/** RuntimeWebPermission. `FETCH` is the host's `web_fetch` (`web:fetch`). */
export const RuntimeWebPermission = {
  UNSPECIFIED: 0,
  SEARCH: 1,
  FETCH: 2,
} as const;
export type RuntimeWebPermission =
  (typeof RuntimeWebPermission)[keyof typeof RuntimeWebPermission];

/** RuntimeUserSummaryPermission. */
export const RuntimeUserSummaryPermission = {
  UNSPECIFIED: 0,
  READ: 1,
} as const;
export type RuntimeUserSummaryPermission =
  (typeof RuntimeUserSummaryPermission)[keyof typeof RuntimeUserSummaryPermission];

/** RuntimePayPermission. */
export const RuntimePayPermission = { UNSPECIFIED: 0, SPEND: 1 } as const;
export type RuntimePayPermission =
  (typeof RuntimePayPermission)[keyof typeof RuntimePayPermission];

/** Translates one enum between its numeric value and its proto3 JSON name. */
interface EnumCodec<E extends number> {
  /** The JSON name, for example `PUBLISH_STATUS_COMPLETE`. */
  encode(value: E): string;
  /**
   * The value for a JSON name or number. A missing field, or a name this
   * client does not know (from a newer platform), reads as UNSPECIFIED (0),
   * as in any proto3 reader that ignores unknown values.
   */
  decode(value: JsonValue | undefined, path: string): E;
}

/**
 * Builds the codec for one enum. Proto3 JSON names are the enum's
 * SCREAMING_SNAKE prefix plus the member key, for example
 * `RUNTIME_GRANT_DURATION_` + `FOR_DURATION`.
 */
function enumCodec<K extends string, E extends number>(
  prefix: string,
  values: Readonly<Record<K, E>>,
  unspecified: E,
): EnumCodec<E> {
  const byName = new Map<string, E>();
  const byValue = new Map<number, string>();
  const members: E[] = [];
  for (const [key, value] of Object.entries<E>(values)) {
    byName.set(`${prefix}${key}`, value);
    byValue.set(value, `${prefix}${key}`);
    members.push(value);
  }
  return {
    encode: (value) => byValue.get(value) ?? `${prefix}UNSPECIFIED`,
    decode: (value, path) => {
      if (value === undefined || value === null) return unspecified;
      if (isJsonString(value)) return byName.get(value) ?? unspecified;
      if (isNumber(value)) {
        return members.find((member) => member === value) ?? unspecified;
      }
      throw malformed(path);
    },
  };
}

const PUBLISH_STATUS = enumCodec(
  "PUBLISH_STATUS_",
  PublishStatus,
  PublishStatus.UNSPECIFIED,
);
const CONNECTOR_GRANT_STATUS = enumCodec(
  "CONNECTOR_GRANT_STATUS_",
  ConnectorGrantStatus,
  ConnectorGrantStatus.UNSPECIFIED,
);
const RUNTIME_APPROVAL_STATUS = enumCodec(
  "RUNTIME_APPROVAL_STATUS_",
  RuntimeApprovalStatus,
  RuntimeApprovalStatus.UNSPECIFIED,
);
const RUNTIME_APPROVAL_DECISION = enumCodec(
  "RUNTIME_APPROVAL_DECISION_",
  RuntimeApprovalDecision,
  RuntimeApprovalDecision.UNSPECIFIED,
);
const RUNTIME_APPROVAL_KIND = enumCodec(
  "RUNTIME_APPROVAL_KIND_",
  RuntimeApprovalKind,
  RuntimeApprovalKind.UNSPECIFIED,
);
const RUNTIME_GRANT_DURATION = enumCodec(
  "RUNTIME_GRANT_DURATION_",
  RuntimeGrantDuration,
  RuntimeGrantDuration.UNSPECIFIED,
);
const PERMISSION_CHOICE_MODE = enumCodec(
  "PERMISSION_CHOICE_MODE_",
  PermissionChoiceMode,
  PermissionChoiceMode.UNSPECIFIED,
);
const MODEL_PIN_MODE = enumCodec(
  "MODEL_PIN_MODE_",
  ModelPinMode,
  ModelPinMode.UNSPECIFIED,
);
const RUNTIME_MEMORY_PERMISSION = enumCodec(
  "RUNTIME_MEMORY_PERMISSION_",
  RuntimeMemoryPermission,
  RuntimeMemoryPermission.UNSPECIFIED,
);
const RUNTIME_WEB_PERMISSION = enumCodec(
  "RUNTIME_WEB_PERMISSION_",
  RuntimeWebPermission,
  RuntimeWebPermission.UNSPECIFIED,
);
const RUNTIME_USER_SUMMARY_PERMISSION = enumCodec(
  "RUNTIME_USER_SUMMARY_PERMISSION_",
  RuntimeUserSummaryPermission,
  RuntimeUserSummaryPermission.UNSPECIFIED,
);
const RUNTIME_PAY_PERMISSION = enumCodec(
  "RUNTIME_PAY_PERMISSION_",
  RuntimePayPermission,
  RuntimePayPermission.UNSPECIFIED,
);

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** google.protobuf.Timestamp. */
export interface Timestamp {
  seconds: bigint;
  nanos: number;
}

/** Converts a Timestamp to a Date (millisecond precision). */
export function timestampDate(timestamp: Timestamp): Date {
  return new Date(
    Number(timestamp.seconds) * 1000 + Math.floor(timestamp.nanos / 1_000_000),
  );
}

/** One namespace (personal or organization) the caller may publish into. */
export interface UserNamespace {
  handle: string;
  displayName: string;
  kind: string;
  role: string;
}

export type WhoAmIRequest = Record<string, never>;

export interface WhoAmIResponse {
  userId: string;
  username: string;
  displayUsername: string;
  email: string;
  namespaces: UserNamespace[];
}

export type GetAllocationRequest = Record<string, never>;

/**
 * The welcome-credit part of the caller's allocation. These are USD amounts
 * as decimal strings (for example "10.000000"); proto3 JSON omits a zero
 * value, so a missing field reads as "0".
 */
export interface GetAllocationResponse {
  welcomeGrantedUsd: string;
  welcomeRemainingUsd: string;
}

export interface InitiatePublishRequest {
  name: string;
  version: string;
  sha256: string;
  sizeBytes: bigint;
  visibility?: string;
  targetNamespace?: string;
  releaseNote?: string;
  /** This client can wait for the person to approve the publish; old aex omits it. */
  supportsVerification?: boolean;
}

export interface InitiatePublishResponse {
  publishId: string;
  uploadUrl: string;
  /** Where to approve the publish; "" unless the publish waits for approval. */
  verifyUrl: string;
  expiresAt?: Timestamp;
}

export interface FinalizePublishRequest {
  publishId: string;
}

/** The published agent; only the fields `aex` reports. */
export interface PublishedAgent {
  id: string;
  name: string;
  version: string;
}

/** One problem the platform found in a published bundle. */
export interface PublishIssue {
  code: string;
  path?: string;
  message: string;
}

export interface FinalizePublishResponse {
  status: PublishStatus;
  publishId: string;
  agent?: PublishedAgent;
  issues: PublishIssue[];
  /** A link that lets someone skip the waitlist; set only after a public publish while the agent has invites left. */
  inviteUrl?: string;
  /** How many invites the agent has left; set together with `inviteUrl`. */
  invitesLeft?: number;
}

/** An agent addressed by its owner's handle and its name. */
export interface AgentHandle {
  owner: string;
  name: string;
}

export interface ResolveBundleDownloadRequest {
  target:
    | { case: "handle"; value: AgentHandle }
    | { case: "agentId"; value: string };
  version: string;
}

/** Runtime capabilities granted to a session. */
export interface RuntimePermissionSet {
  memory: RuntimeMemoryPermission[];
  web: RuntimeWebPermission[];
  userSummary: RuntimeUserSummaryPermission[];
  pay: RuntimePayPermission[];
}

export interface ResolveBundleDownloadResponse {
  agentId: string;
  bundleId: string;
  name: string;
  version: string;
  sha256: string;
  sizeBytes: bigint;
  downloadUrl: string;
  expiresAt?: Timestamp;
}

/** One model slot a manifest declares. */
export interface ModelSlot {
  alias: string;
  type: string;
  recommendedModels: string[];
  capabilities: string[];
  optional: boolean;
  description?: string;
  /** A speech alias's required languages; absent when it has none. */
  languages?: string[];
}

/** The agent a local session runs, described from its manifest. */
export interface LocalAgentDescriptor {
  name: string;
  recommendedModel?: string;
  modelCapabilities: string[];
  mcp: Record<string, { url: string }>;
  modelSlots: ModelSlot[];
}

export interface CreateLocalChatSessionRequest {
  target:
    | { case: "agentId"; value: string }
    | { case: "local"; value: LocalAgentDescriptor };
  selectedPermissions: RuntimePermissionSet;
  permissionChoiceMode: PermissionChoiceMode;
  selectedMcpKeys: string[];
  model?: string;
  bundleId?: string;
  selectedConnectorIds: string[];
  modelOverrides: Record<string, string>;
  /** True asks for a run with no files scope (`aex run --from-export`). */
  localFilesOnly?: boolean;
  /**
   * True: the owner turns internet on for a `"none"` agent (`aex run
   * --internet`). A launch setting, not a permission, so it travels beside
   * `selectedPermissions`. Sent only when true.
   */
  internet?: boolean;
}

/** A connector attached to a local session. */
export interface LocalMcpConnector {
  id: string;
  name: string;
}

/** A model alias and the model the platform resolved it to. */
export interface ResolvedModel {
  alias: string;
  type: string;
  model?: string;
  /** Why the platform could not resolve the alias; only when `model` is unset. */
  unavailableReason?: string;
}

export interface CreateLocalChatSessionResponse {
  chatSessionId: string;
  runtimeToken: string;
  expiresAt?: Timestamp;
  tokensUrl: string;
  runtimeUrl: string;
  grantedPermissions?: RuntimePermissionSet;
  connectors: LocalMcpConnector[];
  model?: string;
  resolvedModels: ResolvedModel[];
  /** The stored `localFilesOnly`. A platform that predates it answers false. */
  localFilesOnly: boolean;
}

export interface TouchChatSessionRequest {
  chatSessionId: string;
}

export interface TouchChatSessionResponse {
  expiresAt?: Timestamp;
}

export interface ReleaseChatSessionRequest {
  chatSessionId: string;
}

export type ReleaseChatSessionResponse = Record<string, never>;

export interface ListConnectorsRequest {
  limit: number;
}

/** One of the caller's connectors; only the fields `aex` reads. */
export interface Connector {
  id: string;
  name: string;
  mcpUrl: string;
  grantStatus: ConnectorGrantStatus;
}

export interface ListConnectorsResponse {
  connectors: Connector[];
}

export interface ListPendingRuntimeApprovalsRequest {
  limit: number;
}

/** A capability the agent asked for mid-run. */
export interface RuntimeApprovalGrant {
  capability: string;
  allowedDurations: RuntimeGrantDuration[];
  connectorRequest?: {
    key: string;
    url: string;
    candidates: { connectorId: string; name: string }[];
  };
}

/** The money a pay approval would move. */
export interface RuntimeApprovalPayment {
  origin: string;
  payTo: string;
  amountUsd: string;
  description: string;
}

/** One runtime approval; only the fields `aex` reads. */
export interface RuntimeApproval {
  destructive?: boolean;
  id: string;
  chatSessionId: string;
  connectorName: string;
  connectorHost: string;
  toolName: string;
  argsSummary: string;
  status: RuntimeApprovalStatus;
  kind: RuntimeApprovalKind;
  payment?: RuntimeApprovalPayment;
  grant?: RuntimeApprovalGrant;
}

export interface ListPendingRuntimeApprovalsResponse {
  approvals: RuntimeApproval[];
}

export interface ResolveRuntimeApprovalRequest {
  rule?: "RUNTIME_APPROVAL_RULE_CONNECTOR";
  approvalId: string;
  decision: RuntimeApprovalDecision;
  alwaysAllow: boolean;
  grantDuration: RuntimeGrantDuration;
  grantDurationSeconds: number;
  grantConnectorId: string;
}

export interface ResolveRuntimeApprovalResponse {
  approval?: RuntimeApproval;
}

// ---------------------------------------------------------------------------
// JSON readers (response side)
// ---------------------------------------------------------------------------

/** True when a JSON value is a finite number. */
function isNumber(value: JsonValue | undefined): value is number {
  return Number(value) === value && Number.isFinite(value);
}

/** Reads a message field; a missing one reads as an empty message. */
function readObject(value: JsonValue | undefined, path: string): JsonObject {
  if (value === undefined || value === null) return {};
  if (!isJsonObject(value)) throw malformed(path);
  return value;
}

/** Reads an optional message field; missing stays undefined. */
function readOptionalObject(
  value: JsonValue | undefined,
  path: string,
): JsonObject | undefined {
  if (value === undefined || value === null) return undefined;
  return readObject(value, path);
}

/** Reads a string field; missing reads as "". */
function readString(value: JsonValue | undefined, path: string): string {
  if (value === undefined || value === null) return "";
  if (!isJsonString(value)) throw malformed(path);
  return value;
}

/** Reads an optional string field; missing stays undefined. */
function readOptionalString(
  value: JsonValue | undefined,
  path: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  return readString(value, path);
}

/** Reads an optional int32 field (a number); missing stays undefined. */
function readOptionalInt(
  value: JsonValue | undefined,
  path: string,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isNumber(value) || !Number.isSafeInteger(value)) throw malformed(path);
  return value;
}

/**
 * Reads the optional invite fields of a FinalizePublish response. The invite
 * is a courtesy on a publish that already succeeded, so a malformed field
 * drops both rather than failing the publish.
 */
function readInvite(
  o: JsonObject,
): Pick<FinalizePublishResponse, "inviteUrl" | "invitesLeft"> {
  try {
    return {
      inviteUrl: readOptionalString(o.inviteUrl, "inviteUrl"),
      invitesLeft: readOptionalInt(o.invitesLeft, "invitesLeft"),
    };
  } catch {
    return {};
  }
}

/** Reads a bool field; missing reads as false. */
function readBool(value: JsonValue | undefined, path: string): boolean {
  if (value === undefined || value === null) return false;
  if (value !== true && value !== false) throw malformed(path);
  return value;
}

/** Reads a uint64 field (a decimal string, or a number); missing reads as 0. */
function readUint64(value: JsonValue | undefined, path: string): bigint {
  if (value === undefined || value === null) return 0n;
  if (isJsonString(value) && /^[0-9]+$/.test(value)) return BigInt(value);
  if (isNumber(value) && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  throw malformed(path);
}

/** Reads a repeated field; missing reads as []. */
function readList<T>(
  value: JsonValue | undefined,
  path: string,
  readItem: (item: JsonValue, itemPath: string) => T,
): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw malformed(path);
  return value.map((item, index) => readItem(item, `${path}[${index}]`));
}

// RFC 3339 as proto3 JSON writes a Timestamp: always a date and a time, an
// optional fraction of up to nine digits, and `Z` or a numeric offset.
const RFC3339 =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/** Reads an optional Timestamp field from its RFC 3339 string. */
function readTimestamp(
  value: JsonValue | undefined,
  path: string,
): Timestamp | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isJsonString(value)) throw malformed(path);
  const match = RFC3339.exec(value);
  const whole = match?.[1];
  const zone = match?.[3];
  if (!whole || !zone) throw malformed(path);
  const ms = Date.parse(`${whole}${zone}`);
  if (!Number.isFinite(ms)) throw malformed(path);
  return {
    seconds: BigInt(Math.floor(ms / 1000)),
    nanos: Number((match?.[2] ?? "").padEnd(9, "0")),
  };
}

/** Reads a RuntimePermissionSet message. */
function readPermissionSet(
  value: JsonValue | undefined,
  path: string,
): RuntimePermissionSet {
  const o = readObject(value, path);
  return {
    memory: readList(o.memory, `${path}.memory`, (item, p) =>
      RUNTIME_MEMORY_PERMISSION.decode(item, p),
    ),
    web: readList(o.web, `${path}.web`, (item, p) =>
      RUNTIME_WEB_PERMISSION.decode(item, p),
    ),
    userSummary: readList(o.userSummary, `${path}.userSummary`, (item, p) =>
      RUNTIME_USER_SUMMARY_PERMISSION.decode(item, p),
    ),
    pay: readList(o.pay, `${path}.pay`, (item, p) =>
      RUNTIME_PAY_PERMISSION.decode(item, p),
    ),
  };
}

/** Reads a RuntimeApproval message. */
function readApproval(
  value: JsonValue | undefined,
  path: string,
): RuntimeApproval {
  const o = readObject(value, path);
  const payment = readOptionalObject(o.payment, `${path}.payment`);
  const grant = readOptionalObject(o.grant, `${path}.grant`);
  const approval: RuntimeApproval = {
    id: readString(o.id, `${path}.id`),
    chatSessionId: readString(o.chatSessionId, `${path}.chatSessionId`),
    connectorName: readString(o.connectorName, `${path}.connectorName`),
    connectorHost: readString(o.connectorHost, `${path}.connectorHost`),
    toolName: readString(o.toolName, `${path}.toolName`),
    argsSummary: readString(o.argsSummary, `${path}.argsSummary`),
    status: RUNTIME_APPROVAL_STATUS.decode(o.status, `${path}.status`),
    kind: RUNTIME_APPROVAL_KIND.decode(o.kind, `${path}.kind`),
  };
  if (readBool(o.destructive, `${path}.destructive`))
    approval.destructive = true;
  if (payment) {
    approval.payment = {
      origin: readString(payment.origin, `${path}.payment.origin`),
      payTo: readString(payment.payTo, `${path}.payment.payTo`),
      amountUsd: readString(payment.amountUsd, `${path}.payment.amountUsd`),
      description: readString(
        payment.description,
        `${path}.payment.description`,
      ),
    };
  }
  if (grant) {
    const request = readOptionalObject(
      grant.connectorRequest,
      `${path}.grant.connectorRequest`,
    );
    approval.grant = {
      capability: readString(grant.capability, `${path}.grant.capability`),
      allowedDurations: readList(
        grant.allowedDurations,
        `${path}.grant.allowedDurations`,
        (item, p) => RUNTIME_GRANT_DURATION.decode(item, p),
      ),
    };
    if (request) {
      const requestPath = `${path}.grant.connectorRequest`;
      approval.grant.connectorRequest = {
        key: readString(request.key, `${requestPath}.key`),
        url: readString(request.url, `${requestPath}.url`),
        candidates: readList(
          request.candidates,
          `${requestPath}.candidates`,
          (item, p) => {
            const c = readObject(item, p);
            return {
              connectorId: readString(c.connectorId, `${p}.connectorId`),
              name: readString(c.name, `${p}.name`),
            };
          },
        ),
      };
    }
  }
  return approval;
}

// ---------------------------------------------------------------------------
// JSON writers (request side)
// ---------------------------------------------------------------------------

/** Encodes a RuntimePermissionSet message. */
function writePermissionSet(set: RuntimePermissionSet): JsonObject {
  return {
    memory: set.memory.map((v) => RUNTIME_MEMORY_PERMISSION.encode(v)),
    web: set.web.map((v) => RUNTIME_WEB_PERMISSION.encode(v)),
    userSummary: set.userSummary.map((v) =>
      RUNTIME_USER_SUMMARY_PERMISSION.encode(v),
    ),
    pay: set.pay.map((v) => RUNTIME_PAY_PERMISSION.encode(v)),
  };
}

/** Encodes a LocalAgentDescriptor message. */
function writeLocalAgent(agent: LocalAgentDescriptor): JsonObject {
  const mcp: JsonObject = {};
  for (const [key, requirement] of Object.entries(agent.mcp)) {
    mcp[key] = { url: requirement.url };
  }
  const out: JsonObject = {
    name: agent.name,
    modelCapabilities: agent.modelCapabilities,
    mcp,
    modelSlots: agent.modelSlots.map((slot) => {
      const encoded: JsonObject = {
        alias: slot.alias,
        type: slot.type,
        recommendedModels: slot.recommendedModels,
        capabilities: slot.capabilities,
        optional: slot.optional,
      };
      if (slot.description !== undefined) {
        encoded.description = slot.description;
      }
      if (slot.languages !== undefined && slot.languages.length > 0) {
        encoded.languages = slot.languages;
      }
      return encoded;
    }),
  };
  if (agent.recommendedModel !== undefined) {
    out.recommendedModel = agent.recommendedModel;
  }
  return out;
}

/** Encodes a CreateLocalChatSessionRequest message. */
function writeCreateLocalChatSession(
  request: CreateLocalChatSessionRequest,
): JsonObject {
  const modelOverrides: JsonObject = {};
  for (const [alias, model] of Object.entries(request.modelOverrides)) {
    modelOverrides[alias] = model;
  }
  const out: JsonObject = {
    selectedPermissions: writePermissionSet(request.selectedPermissions),
    permissionChoiceMode: PERMISSION_CHOICE_MODE.encode(
      request.permissionChoiceMode,
    ),
    selectedMcpKeys: request.selectedMcpKeys,
    selectedConnectorIds: request.selectedConnectorIds,
    modelOverrides,
  };
  if (request.target.case === "agentId") {
    out.agentId = request.target.value;
  } else {
    out.local = writeLocalAgent(request.target.value);
  }
  if (request.model !== undefined) out.model = request.model;
  if (request.bundleId !== undefined) out.bundleId = request.bundleId;
  if (request.localFilesOnly) out.localFilesOnly = true;
  if (request.internet) out.internet = true;
  return out;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** Options for one call. */
export interface CallOptions {
  /** Aborts the call; an abort surfaces as Code.Canceled or DeadlineExceeded. */
  signal?: AbortSignal;
}

/** The platform methods `aex` calls. */
export interface AppServiceClient {
  whoAmI(
    request: WhoAmIRequest,
    options?: CallOptions,
  ): Promise<WhoAmIResponse>;
  getAllocation(
    request: GetAllocationRequest,
    options?: CallOptions,
  ): Promise<GetAllocationResponse>;
  initiatePublish(
    request: InitiatePublishRequest,
    options?: CallOptions,
  ): Promise<InitiatePublishResponse>;
  finalizePublish(
    request: FinalizePublishRequest,
    options?: CallOptions,
  ): Promise<FinalizePublishResponse>;
  resolveBundleDownload(
    request: ResolveBundleDownloadRequest,
    options?: CallOptions,
  ): Promise<ResolveBundleDownloadResponse>;
  createLocalChatSession(
    request: CreateLocalChatSessionRequest,
    options?: CallOptions,
  ): Promise<CreateLocalChatSessionResponse>;
  touchChatSession(
    request: TouchChatSessionRequest,
    options?: CallOptions,
  ): Promise<TouchChatSessionResponse>;
  releaseChatSession(
    request: ReleaseChatSessionRequest,
    options?: CallOptions,
  ): Promise<ReleaseChatSessionResponse>;
  archiveLocalDevChats(
    options?: CallOptions,
  ): Promise<{ archivedCount: number }>;
  listConnectors(
    request: ListConnectorsRequest,
    options?: CallOptions,
  ): Promise<ListConnectorsResponse>;
  listPendingRuntimeApprovals(
    request: ListPendingRuntimeApprovalsRequest,
    options?: CallOptions,
  ): Promise<ListPendingRuntimeApprovalsResponse>;
  resolveRuntimeApproval(
    request: ResolveRuntimeApprovalRequest,
    options?: CallOptions,
  ): Promise<ResolveRuntimeApprovalResponse>;
  listAvailableModels(
    request: ListAvailableModelsRequest,
    options?: CallOptions,
  ): Promise<ListAvailableModelsResponse>;
  switchChatModel(
    request: SwitchChatModelRequest,
    options?: CallOptions,
  ): Promise<SwitchChatModelResponse>;
}

export interface AvailableModel {
  model: string;
  capabilities: string[];
  type: string;
  zeroDataRetention?: boolean;
}

export interface ListAvailableModelsRequest {
  type?: string;
  chatSessionId?: string;
  alias?: string;
}

export interface ListAvailableModelsResponse {
  models: AvailableModel[];
  requiredCapabilities: string[];
}

export interface SwitchChatModelRequest {
  chatSessionId: string;
  alias: string;
  expectedModel?: string;
  mode: ModelPinMode;
  model?: string;
}

export interface SwitchChatModelResponse {
  alias: string;
  model: string;
  mode: ModelPinMode;
}

/**
 * Supplies the bearer token for a call. `force` asks for a newly minted one
 * (the retry after an Unauthenticated answer). Returns undefined for an
 * anonymous client.
 */
export type AccessTokenSource = (force: boolean) => Promise<string | undefined>;

/** Reads a failed response into a PlatformError. */
async function errorFromResponse(response: Response): Promise<PlatformError> {
  const metadata = new Headers();
  for (const [name, value] of response.headers) {
    // Connect sends unary trailers as `trailer-` prefixed headers.
    metadata.append(name.replace(/^trailer-/i, ""), value);
  }
  const body = parseJsonText(await response.text().catch(() => ""));
  const parsed = isJsonObject(body) ? body : {};
  const code = KNOWN_CODES.find((known) => known === parsed.code);
  const message = isJsonString(parsed.message)
    ? parsed.message
    : `HTTP ${response.status} ${response.statusText}`.trim();
  return new PlatformError(
    message,
    code ?? codeForHttpStatus(response.status),
    metadata,
  );
}

/** The error for a call that never got an HTTP response. */
function errorFromTransport(cause: Error, signal?: AbortSignal): PlatformError {
  if (signal?.aborted) {
    const timedOut =
      signal.reason instanceof Error && signal.reason.name === "TimeoutError";
    return new PlatformError(
      timedOut ? "the call timed out" : "the call was canceled",
      timedOut ? Code.DeadlineExceeded : Code.Canceled,
    );
  }
  return new PlatformError(cause.message, Code.Unavailable);
}

/** Sends one unary call and returns the decoded JSON body. */
async function postOnce(
  url: string,
  body: JsonObject,
  token: string | undefined,
  options: CallOptions | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<JsonValue> {
  const headers = new Headers({
    "content-type": "application/json",
    "connect-protocol-version": "1",
  });
  if (token) headers.set("authorization", `Bearer ${token}`);
  let response: Response;
  try {
    // Read the global at call time, so a test that replaces it is honored.
    response = await (fetchImpl ?? fetch)(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: options?.signal,
    });
  } catch (cause) {
    throw errorFromTransport(
      cause instanceof Error ? cause : new Error(String(cause)),
      options?.signal,
    );
  }
  if (!response.ok) throw await errorFromResponse(response);
  // The body can stall or drop after the headers: that is a transport
  // failure too (a timeout is DeadlineExceeded), not an unmapped error.
  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    throw errorFromTransport(
      cause instanceof Error ? cause : new Error(String(cause)),
      options?.signal,
    );
  }
  const parsed = parseJsonText(text);
  if (parsed === undefined) throw malformed("body");
  return parsed;
}

/**
 * Builds a client for `platformUrl`. Each call gets its token from `tokens`
 * and, when the platform answers Unauthenticated, retries once with a newly
 * minted token. Any second failure propagates.
 */
export function createAppServiceClient(
  platformUrl: string,
  tokens: AccessTokenSource,
  fetchImpl?: typeof fetch,
): AppServiceClient {
  const base = `${platformUrl.replace(/\/+$/u, "")}/api/v1/rpc/${SERVICE_PATH}`;

  const call = async (
    method: string,
    body: JsonObject,
    options: CallOptions | undefined,
  ): Promise<JsonObject> => {
    const url = `${base}/${method}`;
    const token = await tokens(false);
    let result: JsonValue;
    try {
      result = await postOnce(url, body, token, options, fetchImpl);
    } catch (error) {
      if (
        token === undefined ||
        !(error instanceof PlatformError) ||
        error.code !== Code.Unauthenticated
      ) {
        throw error;
      }
      result = await postOnce(
        url,
        body,
        await tokens(true),
        options,
        fetchImpl,
      );
    }
    return readObject(result, method);
  };

  return {
    async getAllocation(_request, options) {
      const o = await call("GetAllocation", {}, options);
      return {
        welcomeGrantedUsd:
          readString(o.welcomeGrantedUsd, "welcomeGrantedUsd") || "0",
        welcomeRemainingUsd:
          readString(o.welcomeRemainingUsd, "welcomeRemainingUsd") || "0",
      };
    },
    async whoAmI(_request, options) {
      const o = await call("WhoAmI", {}, options);
      return {
        userId: readString(o.userId, "userId"),
        username: readString(o.username, "username"),
        displayUsername: readString(o.displayUsername, "displayUsername"),
        email: readString(o.email, "email"),
        namespaces: readList(o.namespaces, "namespaces", (item, p) => {
          const n = readObject(item, p);
          return {
            handle: readString(n.handle, `${p}.handle`),
            displayName: readString(n.displayName, `${p}.displayName`),
            kind: readString(n.kind, `${p}.kind`),
            role: readString(n.role, `${p}.role`),
          };
        }),
      };
    },

    async initiatePublish(request, options) {
      const body: JsonObject = {
        name: request.name,
        version: request.version,
        sha256: request.sha256,
        sizeBytes: request.sizeBytes.toString(),
      };
      if (request.visibility !== undefined)
        body.visibility = request.visibility;
      if (request.targetNamespace !== undefined) {
        body.targetNamespace = request.targetNamespace;
      }
      if (request.releaseNote !== undefined) {
        body.releaseNote = request.releaseNote;
      }
      if (request.supportsVerification) body.supportsVerification = true;
      const o = await call("InitiatePublish", body, options);
      return {
        publishId: readString(o.publishId, "publishId"),
        uploadUrl: readString(o.uploadUrl, "uploadUrl"),
        verifyUrl: readString(o.verifyUrl, "verifyUrl"),
        expiresAt: readTimestamp(o.expiresAt, "expiresAt"),
      };
    },

    async finalizePublish(request, options) {
      const o = await call(
        "FinalizePublish",
        { publishId: request.publishId },
        options,
      );
      const agent = readOptionalObject(o.agent, "agent");
      return {
        status: PUBLISH_STATUS.decode(o.status, "status"),
        publishId: readString(o.publishId, "publishId"),
        agent: agent
          ? {
              id: readString(agent.id, "agent.id"),
              name: readString(agent.name, "agent.name"),
              version: readString(agent.version, "agent.version"),
            }
          : undefined,
        issues: readList(o.issues, "issues", (item, p) => {
          const issue = readObject(item, p);
          return {
            code: readString(issue.code, `${p}.code`),
            path: readOptionalString(issue.path, `${p}.path`),
            message: readString(issue.message, `${p}.message`),
          };
        }),
        ...readInvite(o),
      };
    },

    async resolveBundleDownload(request, options) {
      const body: JsonObject = { version: request.version };
      if (request.target.case === "handle") {
        body.handle = {
          owner: request.target.value.owner,
          name: request.target.value.name,
        };
      } else {
        body.agentId = request.target.value;
      }
      const o = await call("ResolveBundleDownload", body, options);
      return {
        agentId: readString(o.agentId, "agentId"),
        bundleId: readString(o.bundleId, "bundleId"),
        name: readString(o.name, "name"),
        version: readString(o.version, "version"),
        sha256: readString(o.sha256, "sha256"),
        sizeBytes: readUint64(o.sizeBytes, "sizeBytes"),
        downloadUrl: readString(o.downloadUrl, "downloadUrl"),
        expiresAt: readTimestamp(o.expiresAt, "expiresAt"),
      };
    },

    async createLocalChatSession(request, options) {
      const o = await call(
        "CreateLocalChatSession",
        writeCreateLocalChatSession(request),
        options,
      );
      const granted = readOptionalObject(
        o.grantedPermissions,
        "grantedPermissions",
      );
      return {
        chatSessionId: readString(o.chatSessionId, "chatSessionId"),
        runtimeToken: readString(o.runtimeToken, "runtimeToken"),
        expiresAt: readTimestamp(o.expiresAt, "expiresAt"),
        tokensUrl: readString(o.tokensUrl, "tokensUrl"),
        runtimeUrl: readString(o.runtimeUrl, "runtimeUrl"),
        grantedPermissions: granted
          ? readPermissionSet(granted, "grantedPermissions")
          : undefined,
        connectors: readList(o.connectors, "connectors", (item, p) => {
          const c = readObject(item, p);
          return {
            id: readString(c.id, `${p}.id`),
            name: readString(c.name, `${p}.name`),
          };
        }),
        model: readOptionalString(o.model, "model"),
        resolvedModels: readList(
          o.resolvedModels,
          "resolvedModels",
          (item, p) => {
            const m = readObject(item, p);
            return {
              alias: readString(m.alias, `${p}.alias`),
              type: readString(m.type, `${p}.type`),
              model: readOptionalString(m.model, `${p}.model`),
              unavailableReason: readOptionalString(
                m.unavailableReason,
                `${p}.unavailableReason`,
              ),
            };
          },
        ),
        localFilesOnly: readBool(o.localFilesOnly, "localFilesOnly"),
      };
    },

    async touchChatSession(request, options) {
      const o = await call(
        "TouchChatSession",
        { chatSessionId: request.chatSessionId },
        options,
      );
      return { expiresAt: readTimestamp(o.expiresAt, "expiresAt") };
    },

    async releaseChatSession(request, options) {
      await call(
        "ReleaseChatSession",
        { chatSessionId: request.chatSessionId },
        options,
      );
      return {};
    },

    async archiveLocalDevChats(options) {
      const result = await call("ArchiveLocalDevChats", {}, options);
      const count = readUint64(result.archivedCount, "archivedCount");
      if (count > 0xffffffffn) throw malformed("archivedCount");
      return { archivedCount: Number(count) };
    },

    async listConnectors(request, options) {
      const o = await call("ListConnectors", { limit: request.limit }, options);
      return {
        connectors: readList(o.connectors, "connectors", (item, p) => {
          const c = readObject(item, p);
          return {
            id: readString(c.id, `${p}.id`),
            name: readString(c.name, `${p}.name`),
            mcpUrl: readString(c.mcpUrl, `${p}.mcpUrl`),
            grantStatus: CONNECTOR_GRANT_STATUS.decode(
              c.grantStatus,
              `${p}.grantStatus`,
            ),
          };
        }),
      };
    },

    async listPendingRuntimeApprovals(request, options) {
      const o = await call(
        "ListPendingRuntimeApprovals",
        { limit: request.limit },
        options,
      );
      return {
        approvals: readList(o.approvals, "approvals", readApproval),
      };
    },

    async resolveRuntimeApproval(request, options) {
      const o = await call(
        "ResolveRuntimeApproval",
        {
          approvalId: request.approvalId,
          decision: RUNTIME_APPROVAL_DECISION.encode(request.decision),
          alwaysAllow: request.alwaysAllow,
          ...(request.rule && { rule: request.rule }),
          grantDuration: RUNTIME_GRANT_DURATION.encode(request.grantDuration),
          grantDurationSeconds: request.grantDurationSeconds,
          grantConnectorId: request.grantConnectorId,
        },
        options,
      );
      const approval = readOptionalObject(o.approval, "approval");
      return {
        approval: approval ? readApproval(approval, "approval") : undefined,
      };
    },

    async listAvailableModels(request, options) {
      const body: JsonObject = {};
      if (request.type !== undefined) body.type = request.type;
      if (request.chatSessionId !== undefined)
        body.chatSessionId = request.chatSessionId;
      if (request.alias !== undefined) body.alias = request.alias;
      const o = await call("ListAvailableModels", body, options);
      return {
        models: readList(o.models, "models", (item, p) => {
          const m = readObject(item, p);
          return {
            model: readString(m.model, `${p}.model`),
            capabilities: readList(
              m.capabilities,
              `${p}.capabilities`,
              readString,
            ),
            type: readString(m.type, `${p}.type`),
            zeroDataRetention:
              m.zeroDataRetention === undefined
                ? undefined
                : readBool(m.zeroDataRetention, `${p}.zeroDataRetention`),
          };
        }),
        requiredCapabilities: readList(
          o.requiredCapabilities,
          "requiredCapabilities",
          readString,
        ),
      };
    },

    async switchChatModel(request, options) {
      const body: JsonObject = {
        chatSessionId: request.chatSessionId,
        alias: request.alias,
        mode: MODEL_PIN_MODE.encode(request.mode),
      };
      if (request.expectedModel !== undefined)
        body.expectedModel = request.expectedModel;
      if (request.model !== undefined) body.model = request.model;
      const o = await call("SwitchChatModel", body, options);
      return {
        alias: readString(o.alias, "alias"),
        model: readString(o.model, "model"),
        mode: MODEL_PIN_MODE.decode(o.mode, "mode"),
      };
    },
  };
}
