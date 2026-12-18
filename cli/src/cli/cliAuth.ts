// The OAuth client id `aex` presents, the scopes it requests at login, and
// the other strings its authorization code login must match on the platform.
//
// Agency checks the client id and scopes: it registers `aex` as a public
// client with exactly these scopes, and enforces the scopes per call. A mismatch surfaces only as `invalid_client`
// at `aex login`, or as tokens without the grants a command needs, so these
// strings must match the platform exactly.
//
// The scope list is additive: new scopes may be appended, but renaming or
// removing one invalidates the `scope` claim in tokens already issued.

/** Permits the publish calls (InitiatePublish / FinalizePublish). */
const SCOPE_AGENT_PUBLISH = "agent:publish";

/**
 * Permits read calls, such as bundle download (ResolveBundleDownload). That
 * reaches the caller's PRIVATE agents and their bundle contents, so a token
 * with this scope can pull any agent the user can see.
 */
const SCOPE_AGENT_READ = "agent:read";

/**
 * Permits the local-run calls (CreateLocalChatSession / TouchChatSession /
 * ReleaseChatSession). The runtime token a local session mints is what the
 * agent presents to the model broker, whose metered usage is billed to the
 * user, so any consent screen for this scope must say so.
 */
const SCOPE_AGENT_RUN = "agent:run";

/** The space-delimited (RFC 6749 §3.3) scope set `aex login` requests. */
export const CLI_TOKEN_SCOPE = `${SCOPE_AGENT_PUBLISH} ${SCOPE_AGENT_READ} ${SCOPE_AGENT_RUN}`;

/** The pre-registered public OAuth client id `aex` presents. */
export const CLI_CLIENT_ID = "aex";

/**
 * The scopes `aex login` asks the authorization endpoint for: the token
 * scopes plus `offline_access`, which is what makes the provider return a
 * refresh token.
 */
export const CLI_LOGIN_SCOPE = `${CLI_TOKEN_SCOPE} offline_access`;

/**
 * The RFC 8707 `resource` `aex` names at the token endpoint. The platform
 * issues a JWT access token for this audience, and accepts a token with this
 * audience only when it was issued to {@link CLI_CLIENT_ID}.
 */
export const CLI_TOKEN_AUDIENCE = "urn:agency:aex";

/**
 * The loopback redirect URI `aex login` listens on, without its port. The
 * platform registers it portless; RFC 8252 §7.3 lets the port vary per login.
 */
export const CLI_LOOPBACK_REDIRECT_URI = "http://127.0.0.1/callback";

/**
 * Path of the platform page that shows the code to paste into
 * `aex login --no-browser`. The redirect URI is this path on the platform
 * origin.
 */
export const CLI_CODE_PAGE_PATH = "/api/v1/oauth/cli/code";
