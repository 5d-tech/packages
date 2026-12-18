// CLI configuration — non-secret preferences persisted at
// `~/.config/aex/config.json` (XDG-aware, next to the credentials directory
// but deliberately a separate file: credentials are 0600 secret material, this
// is plain preference state). configHome.ts owns the directory and the
// one-time copy from `~/.config/silver`, which earlier versions used.
//
// Keys:
// - `pic`: the default PIC profile, stored with the profiles in runtime.json.
//   An unset preference selects the built-in Agency profile.
// - `platform`: the default backend origin every command targets when neither
//   `--platform` nor `$AEX_PLATFORM_URL` is given. It is written automatically
//   by `aex login` (logging in IS choosing your platform, the `gh auth login`
//   model) and can be inspected/changed with `aex config`.
// - `chat`: the web chat page `aex run --chat` opens. `$AEX_CHAT_URL` beats
//   it; with neither set, `--chat` opens the platform's own web app.
// - `image`: the default agrt OCI image `aex run` boots. `--image` and
//   `$AEX_IMAGE` beat it; with none set, `aex run` uses the default image.
// - `scene-renderer`: the default `--scene-renderer` for `aex chat` and
//   `aex run --tui`. The flag and `$AEX_SCENE_RENDERER` beat it; with none
//   set, the renderer is `auto`.
//
// Platform resolution precedence (see resolvePlatformUrl):
//   1. --platform flag        — explicit one-off override
//   2. $AEX_PLATFORM_URL      — CI / scripting
//   3. config `platform` key  — the persisted default
//   4. https://app.agency     — the production platform

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runtimeConfigurationStore } from "@pic-protocol/core/configuration";
import {
  type JsonObject,
  parseJsonObjectText,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { aexConfigDir, prepareConfigDir } from "./configHome";
import { credentialOrigin } from "./credentials";
import { jsonNumber, jsonString } from "./json";
import {
  SCENE_RENDERER_MODES,
  type SceneRendererMode,
  sceneRendererMode,
} from "./sceneRendererMode";

/** On-disk shape. Versioned like the credential file so future keys or
 * format changes stay detectable. */
interface CliConfig {
  version: 1;
  /** Default backend origin commands target when no override is given. */
  platform?: string;
  /** Web chat page `aex run --chat` opens, overriding the platform's. */
  chat?: string;
  /** Default agrt OCI image `aex run` boots (supports `local://<tag>`). */
  image?: string;
  /** Default scene renderer for `aex chat` and `aex run --tui`. */
  "scene-renderer"?: string;
}

/** The keys `aex config` reads and writes. */
export const CONFIG_KEYS = [
  "platform",
  "chat",
  "image",
  "scene-renderer",
  "pic",
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** Narrows a user-typed key, or throws naming the known keys. */
export function parseConfigKey(key: string): ConfigKey {
  const known = CONFIG_KEYS.find((candidate) => candidate === key);
  if (known) {
    return known;
  }
  throw new Error(`unknown key "${key}" (known: ${CONFIG_KEYS.join(", ")})`);
}

/**
 * The built-in fallback when nothing configures a platform: production Agency.
 * Local platform development sets `--platform`, `$AEX_PLATFORM_URL` or
 * `aex config set platform http://localhost:3000`.
 */
export const DEFAULT_PLATFORM_URL = "https://app.agency";

/** Resolves the file containing a preference under the current config home. */
export function configPath(key?: ConfigKey): string {
  return join(aexConfigDir(), key === "pic" ? "runtime.json" : "config.json");
}

const warnedConfigPaths = new Set<string>();

/** One stderr line per file per process: the config exists but is not JSON. */
function warnConfigIgnored(path: string): void {
  if (warnedConfigPaths.has(path)) return;
  warnedConfigPaths.add(path);
  console.error(`warning: ignoring ${path}: it is not valid JSON`);
}

/** Reads the config file, or an empty config when absent/unreadable/not a
 * shape this CLI understands. */
async function readConfig(): Promise<CliConfig> {
  const empty: CliConfig = { version: 1 };
  try {
    await prepareConfigDir();
    const text = await readFile(configPath(), "utf8");
    if (parseJsonText(text) === undefined) warnConfigIgnored(configPath());
    const raw = parseJsonObjectText(text);
    if (jsonNumber(raw?.version) !== 1) return empty;
    return {
      version: 1,
      platform: jsonString(raw?.platform),
      chat: jsonString(raw?.chat),
      image: jsonString(raw?.image),
      "scene-renderer": jsonString(raw?.["scene-renderer"]),
    };
  } catch {
    return empty;
  }
}

/** What a write starts from: the whole object on disk, so keys this version
 * does not know (a newer aex wrote them) survive a `set` or `unset`. */
type ConfigFile = JsonObject;

/**
 * The config a write starts from. Refuses, without touching the file, while
 * it exists and is not an aex config this version understands: not valid
 * JSON, not an object, or an object whose `version` is not 1. A write would
 * replace what the person may want to fix by hand, or what a newer aex wrote.
 * A missing or empty file starts as `{version: 1}`; one aex cannot read
 * (permissions, a directory) refuses too, since replacing it would lose what
 * it holds. Reads (readConfig) still treat these shapes as an empty config.
 */
async function readConfigForWrite(): Promise<ConfigFile> {
  await prepareConfigDir();
  const path = configPath();
  let text: string | undefined;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error ? String(error.code) : "";
    if (code !== "ENOENT") {
      throw new Error(
        `aex can't read ${path} (${code || String(error)}), so it won't overwrite it. Fix its permissions or remove it, then try again.`,
      );
    }
  }
  if (text === undefined || text.trim() === "") return { version: 1 };
  if (parseJsonText(text) === undefined) {
    throw new Error(
      `${path} is not valid JSON, so aex won't overwrite it. Fix or remove the file, then try again.`,
    );
  }
  const raw = parseJsonObjectText(text);
  if (raw === undefined || jsonNumber(raw.version) !== 1) {
    throw new Error(
      `${path} is not an aex config this version understands (expected an object with "version": 1), so aex won't overwrite it. Fix or remove the file, then try again.`,
    );
  }
  return { ...raw };
}

/** Writes the config file, creating the directory (0700, shared with the
 * credential store) when needed. */
async function writeConfig(config: ConfigFile): Promise<void> {
  await prepareConfigDir();
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Temp-file + rename so a concurrent reader never sees a torn file; racing
  // writers are last-write-wins.
  const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
  await writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`);
  await rename(tempPath, path);
}

/** The name reserved for the platform PIC in aex. */
export const AGENCY_PIC = "agency";

/** Keep the wizard, providers use --default and aex config on one revisioned store. */
export async function runtimeConfigStore() {
  await prepareConfigDir();
  return runtimeConfigurationStore(aexConfigDir());
}

/** Clear the local override to select Agency. No account or provider setup is required. */
async function setPicProfile(value: string) {
  const store = await runtimeConfigStore();
  const config = await store.read();
  const original = config.defaultProfile;
  const previous = original ?? AGENCY_PIC;
  const profile = value.trim();
  if (profile === AGENCY_PIC) delete config.defaultProfile;
  else {
    if (
      ![...config.profiles, ...(config.customProfiles ?? [])].some(
        (entry) => entry.name === profile,
      )
    )
      throw new Error(
        `PIC profile not found: ${profile}. Run aex pic list or aex setup.`,
      );
    config.defaultProfile = profile;
  }
  if (original !== config.defaultProfile) await store.write(config);
  return { previous, value: profile };
}

/** Returns the configured default platform origin, or null when unset. */
export async function getConfiguredPlatform(): Promise<string | null> {
  return getConfigValue("platform");
}

/** PIC always has an effective default. Other unset preferences return null. */
export async function getConfigValue(key: ConfigKey): Promise<string | null> {
  if (key === "pic") {
    const { defaultProfile } = await (await runtimeConfigStore()).read();
    // An early local profile called "agency" must not silently start spending on the platform.
    if (defaultProfile === AGENCY_PIC)
      throw new Error(
        "Your local profile uses the reserved name 'agency'. Rename it and its defaultProfile in runtime.json or run aex config unset pic to use Agency.",
      );
    return defaultProfile ?? AGENCY_PIC;
  }
  return (await readConfig())[key] ?? null;
}

/**
 * Persists a value and returns it normalized: `platform` to its origin,
 * `chat` to a full URL (a path is kept), `image` trimmed with no whitespace,
 * `scene-renderer` to one of the renderer names.
 * Throws on an invalid value so a typo fails loudly instead of silently
 * configuring a dead default.
 */
export async function setConfigValue(
  key: ConfigKey,
  value: string,
): Promise<{ value: string; previous: string | null }> {
  if (key === "pic") return setPicProfile(value);
  const normalized = normalizeConfigValue(key, value);
  const config = await readConfigForWrite();
  const previous = jsonString(config[key]) ?? null;
  config[key] = normalized;
  await writeConfig(config);
  return { value: normalized, previous };
}

function normalizeConfigValue(key: ConfigKey, value: string): string {
  if (key === "platform") return credentialOrigin(value);
  if (key === "chat") return new URL(value).toString();
  if (key === "scene-renderer") {
    const mode = sceneRendererMode(value.trim());
    if (!mode) {
      throw new Error(
        `invalid scene renderer "${value}" (choices: ${SCENE_RENDERER_MODES.join(", ")})`,
      );
    }
    return mode;
  }
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`invalid image reference "${value}"`);
  }
  return trimmed;
}

/** Removes a value and returns the one it held, or null when it was unset. */
export async function unsetConfigValue(key: ConfigKey): Promise<string | null> {
  if (key === "pic") return (await setPicProfile(AGENCY_PIC)).previous;
  const config = await readConfigForWrite();
  const previous = jsonString(config[key]) ?? null;
  if (key in config) {
    delete config[key];
    await writeConfig(config);
  }
  return previous;
}

/**
 * The web chat page `aex run --chat` opens when one is configured:
 * `$AEX_CHAT_URL`, then the config `chat` key. Null means "use the platform's
 * web app".
 */
export async function resolveConfiguredChatUrl(): Promise<string | null> {
  return (
    process.env.AEX_CHAT_URL?.trim() || (await getConfigValue("chat")) || null
  );
}

/**
 * The agrt OCI image `aex run` boots when one is configured:
 * `$AEX_IMAGE`, then the config `image` key. Null means "use the built-in
 * default image".
 */
export async function resolveConfiguredImage(): Promise<string | null> {
  return (
    process.env.AEX_IMAGE?.trim() || (await getConfigValue("image")) || null
  );
}

/**
 * The scene renderer for `aex chat` and `aex run --tui`: the flag (commander
 * also reads `$AEX_SCENE_RENDERER` into it), then the config
 * `scene-renderer` key, then `auto`. A hand-edited unknown value counts as
 * unset.
 */
export async function resolveSceneRenderer(
  explicit?: SceneRendererMode,
): Promise<SceneRendererMode> {
  return (
    explicit ??
    sceneRendererMode((await getConfigValue("scene-renderer")) ?? undefined) ??
    "auto"
  );
}

/**
 * Persists `platformUrl`'s normalized origin as the default platform and
 * returns it. Throws on an unparsable URL so a typo fails loudly instead of
 * silently configuring a dead default. Returns the previous value so callers
 * can report a change.
 */
export async function setConfiguredPlatform(
  platformUrl: string,
): Promise<{ origin: string; previous: string | null }> {
  const { value, previous } = await setConfigValue("platform", platformUrl);
  return { origin: value, previous };
}

/**
 * Resolves the backend base URL for a command using the precedence chain
 * documented above. Trailing slashes are stripped so path concatenation is
 * uniform.
 */
export async function resolvePlatformUrl(explicit?: string): Promise<string> {
  const url =
    explicit ??
    process.env.AEX_PLATFORM_URL ??
    (await getConfiguredPlatform()) ??
    DEFAULT_PLATFORM_URL;
  return url.replace(/\/+$/, "");
}
