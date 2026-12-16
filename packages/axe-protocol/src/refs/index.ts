// Public surface of @axe-protocol/core/refs: the rules for the three parts of
// an agent ref (`@handle/name[@version]`). The handle names the owner's
// namespace on Agency, the name is the agent's `agent.json` name, and the
// version is the published version key. Agency validates the same rules on
// every write, so `aex` uses them to reject a bad ref before it calls the
// platform.

export {
  AGENT_NAME_MAX_LENGTH,
  AGENT_NAME_MIN_LENGTH,
  invalidAgentNameReason,
  isValidAgentName,
} from "./agentName";
export { AGENT_REF_NAME_PATTERN, AGENT_REF_VERSION_PATTERN } from "./agentRef";
export {
  HANDLE_MAX_LENGTH,
  HANDLE_MIN_LENGTH,
  invalidHandleReason,
  isValidHandle,
  normalizeHandle,
  RESERVED_HANDLES,
} from "./handle";
