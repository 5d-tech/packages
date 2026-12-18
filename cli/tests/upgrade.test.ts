// `aex upgrade` (src/cli/upgrade.ts) against a fake platform on port 0 that
// answers HEAD and GET <platform>/aex/kit/download like the host's contract
// and records every request. The login is real: credentials are stored under
// a temp XDG_CONFIG_HOME and the fake serves the OAuth refresh grant.
//
// Real: HTTP, the credential store, the system `unzip` and `bash`, and a tiny
// kit zip (made with `zip`) whose aex-kit/install.sh is a stub that writes a
// marker file. The session regression runs the real installer and a fresh
// Portal agent on either side of the upgrade. It substitutes local downloads
// and checks rollback on copy, activation, interruption and linking failures.
//
// Accepts: a newer version installs; the same version stops with no GET; a
//   401 refreshes once and succeeds.
// Rejects: two 401s (run `aex login`), no login, 503, a 302, a bad or missing
//   X-Aex-Kit-Version (nothing is downloaded), a failing installer. Before
//   any request: a platform that is not https and not host-local http, and a
//   kit folder without aex/aex.mjs.
// No kit, and no request: with AEX_HOME unset or blank it is an npm install,
//   told how to update with npm; with AEX_HOME naming a folder that holds no
//   kit, it is told how to switch to npm.
// The download's temp folder is gone after a success and after a failure
// (TMPDIR points at a per-test folder).

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentClient, createFixtureAgent } from "@portal-protocol/core/v1";
import { saveCredentials } from "../src/cli/credentials";
import {
  chooseRunSession,
  openRunSession,
  type RunSession,
} from "../src/cli/runSession";
import {
  lockSession,
  makeSessionFolders,
  readSessionLog,
  type SessionFolders,
  sessionFolders,
  writeSessionMeta,
} from "../src/cli/sessionFolders";
import {
  aexHomeNoKitMessage,
  NPM_UPDATE_MESSAGE,
  runUpgrade,
} from "../src/cli/upgrade";

import { rememberingTurn } from "./rememberingTurn";

/** An unsigned JWT with the given exp (ms), the shape the CLI reads. */
function makeJwt(expiresAtMs: number, marker: string): string {
  const encode = (value: { alg: string } | { exp: number; marker: string }) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ exp: Math.floor(expiresAtMs / 1000), marker })}.sig`;
}

/** One request the fake download saw. */
interface Seen {
  method: string;
  authorization: string;
}

/** What the fake platform does next, and what it saw. */
interface FakeState {
  version: string;
  accepted: string;
  status: number;
  header: string;
  zip: Uint8Array;
  rejectAll: boolean;
  requests: Seen[];
  refreshes: number;
}

const fake: FakeState = {
  version: "0.2.0-bbbbbbb",
  /** The one bearer the download accepts; "" accepts any. */
  accepted: "",
  /** Status to answer instead of the kit (503, 302, ...). */
  status: 0,
  /** The version header to send ("" omits it). */
  header: "",
  zip: new Uint8Array(),
  /** Answer 401 to every request, whatever the bearer. */
  rejectAll: false,
  requests: [],
  refreshes: 0,
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/auth/oauth2/token") {
      fake.refreshes += 1;
      const token = makeJwt(Date.now() + 15 * 60 * 1000, `r${fake.refreshes}`);
      fake.accepted = token;
      return Response.json({
        access_token: token,
        refresh_token: `refresh-${fake.refreshes}`,
        expires_in: 900,
        token_type: "Bearer",
      });
    }
    if (url.pathname !== "/aex/kit/download") {
      return new Response("not found", { status: 404 });
    }
    const authorization = req.headers.get("authorization") ?? "";
    fake.requests.push({ method: req.method, authorization });
    if (
      fake.rejectAll ||
      (fake.accepted && authorization !== `Bearer ${fake.accepted}`)
    ) {
      return new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer error="invalid_token"' },
      });
    }
    if (fake.status === 302) {
      return new Response(null, {
        status: 302,
        headers: { location: "/login" },
      });
    }
    if (fake.status) return new Response("no release", { status: fake.status });
    const headers = new Headers({
      "content-type": "application/zip",
      "cache-control": "private, no-store",
    });
    if (fake.header) headers.set("x-aex-kit-version", fake.header);
    return new Response(req.method === "HEAD" ? null : fake.zip, { headers });
  },
});
const platform = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

let dir: string;
let kit: string;
let marker: string;
let originalXdg: string | undefined;
let originalTmp: string | undefined;
let tmp: string;

/** The env `runUpgrade` sees: the installed kit and the stub's marker path. */
function env() {
  return { AEX_HOME: kit, UPGRADE_MARKER: marker };
}

/** Builds a kit zip whose install.sh is `script`. */
async function buildZip(version: string, script: string): Promise<Uint8Array> {
  const root = join(dir, `zipsrc-${version}`);
  await mkdir(join(root, "aex-kit"), { recursive: true });
  await writeFile(join(root, "aex-kit", "install.sh"), `${script}\n`);
  const zip = join(dir, `${version}.zip`);
  execFileSync("zip", ["-qry", zip, "aex-kit"], { cwd: root });
  return readFile(zip);
}

/** A fetch that records each URL into `sent` and fails as if offline. */
function recordingFetch(sent: string[]): typeof fetch {
  const offline = async (input: string | URL | Request) => {
    sent.push(input instanceof Request ? input.url : String(input));
    throw new Error("offline");
  };
  return Object.assign(offline, { preconnect: fetch.preconnect });
}

/** Stores a login with a fresh access token the download accepts. */
async function login(accepted = true): Promise<string> {
  const token = makeJwt(Date.now() + 10 * 60 * 1000, "stored");
  if (accepted) fake.accepted = token;
  await saveCredentials(platform, {
    kind: "oauth2",
    refreshToken: "refresh-0",
    accessToken: token,
    accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  return token;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-upgrade-test-"));
  kit = join(dir, "installed");
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  await writeFile(join(kit, "VERSION"), "0.1.0-aaaaaaa\n");
  marker = join(dir, "marker");
  originalXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  tmp = join(dir, "tmp");
  await mkdir(tmp);
  originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  Object.assign(fake, {
    version: "0.2.0-bbbbbbb",
    accepted: "",
    status: 0,
    rejectAll: false,
    header: "0.2.0-bbbbbbb",
    requests: [],
    refreshes: 0,
    zip: await buildZip(
      "0.2.0-bbbbbbb",
      'echo "installed $AEX_HOME" > "$UPGRADE_MARKER"',
    ),
  });
});

afterEach(async () => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  await rm(dir, { recursive: true, force: true });
});

/** Runs the upgrade against the fake platform. */
const upgrade = () => runUpgrade({ platformUrl: platform, env: env() });

describe("the kit is current", () => {
  test("the installed version stops after the HEAD with no download", async () => {
    await login();
    fake.header = "0.1.0-aaaaaaa";
    expect(await upgrade()).toEqual({
      status: "up-to-date",
      version: "0.1.0-aaaaaaa",
    });
    expect(fake.requests.map((r) => r.method)).toEqual(["HEAD"]);
    expect(await readdir(dir)).not.toContain("marker");
    expect(fake.refreshes).toBe(0);
  });
});

/** Start a fresh Portal agent for every probe, as a cold resume would. */
async function promptSavedSession(
  folders: SessionFolders,
  run: RunSession,
  prompt: string,
): Promise<string> {
  const server = Bun.serve({
    port: 0,
    fetch: createFixtureAgent({ runTurn: rememberingTurn }).fetch,
  });
  const url = `http://localhost:${server.port}`;
  try {
    const opened = await openRunSession(url, run, folders);
    try {
      const chat = await new AgentClient({ baseUrl: url }).resumeSession(
        run.sessionId,
      );
      try {
        return (await chat.promptAndWait(prompt)).text;
      } finally {
        chat.dispose();
      }
    } finally {
      await opened.close();
    }
  } finally {
    server.stop(true);
  }
}

describe("a newer kit", () => {
  for (const alias of [false, true]) {
    test(`the installer refuses a destination inside the download${alias ? " through a symlink" : ""}`, async () => {
      // Staging beside a nested destination would copy the kit into itself.
      const script = join(kit, "install.sh");
      await copyFile(join(import.meta.dir, "../../kit/install.sh"), script);
      const parent = join(kit, "nested");
      await mkdir(parent);
      const link = join(dir, "alias");
      if (alias) await symlink(parent, link);
      // Stop an unguarded installer before it can recursively copy the fixture.
      await writeFile(join(dir, "cp"), "#!/bin/sh\nexit 27\n", { mode: 0o755 });
      const result = spawnSync("bash", [script], {
        encoding: "utf8",
        env: {
          HOME: dir,
          PATH: `${dir}:${process.env.PATH}`,
          AEX_HOME: join(alias ? link : parent, "missing", "installed"),
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("outside the downloaded kit");
      expect(await readdir(parent)).toEqual([]);
    });
  }

  /** Serve the real installer and seed a saved session in the previous kit. */
  async function installerFixture() {
    await login();
    const source = join(dir, "release", "aex-kit");
    const scenes = join(source, "aex/scenes");
    const assets = join(scenes, "pixel-platforms");
    const target = `${process.platform}-${process.arch}`;
    const bin = join(dir, "bin");
    await mkdir(bin);
    await mkdir(assets, { recursive: true });
    await writeFile(join(source, "VERSION"), fake.version);
    await writeFile(join(source, "aex/aex.mjs"), "");
    await writeFile(join(assets, `${target}.node`), "binding");
    await writeFile(join(assets, "pixel.cjs"), "presenter");
    await writeFile(join(assets, "NOTICE.pixel"), "notice");
    const scripts = join(import.meta.dir, "../../kit");
    await copyFile(join(scripts, "install.sh"), join(source, "install.sh"));
    // Stand in for the two online downloads. Both installers and unzip run normally.
    await writeFile(
      join(bin, "npm"),
      "#!/bin/sh\nmkdir -p node_modules/playwright-core\ntouch node_modules/playwright-core/index.js\n",
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "curl"),
      '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncp "$TEST_ELECTRON_ZIP" "$2"\n',
      { mode: 0o755 },
    );
    // Record each fault where it occurs so an earlier failure cannot pass.
    const realCp = Bun.which("cp");
    const realNode = Bun.which("node");
    if (!realCp || !realNode)
      throw new Error("Installer tests need cp and node");
    await writeFile(
      join(bin, "cp"),
      `#!/bin/sh
if [ "$UPGRADE_FAULT" = copy ] && [ "$2" = "$AEX_HOME/sessions" ]; then
  echo copy > "$UPGRADE_MARKER"
  exit 27
fi
exec "$REAL_CP" "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "node"),
      `#!/bin/sh
case "$3" in */.aex-stage.*/aex-kit)
  case "$UPGRADE_FAULT" in
    activate)
      [ ! -e "$AEX_HOME" ] && [ -f "$HOME"/.aex-backup.*/kit/VERSION ] && echo activate > "$UPGRADE_MARKER"
      exit 28 ;;
    interrupt)
      "$REAL_NODE" "$@" || exit 29
      echo interrupt > "$UPGRADE_MARKER"
      kill -TERM "$PPID"
      exit 0 ;;
  esac ;;
esac
exec "$REAL_NODE" "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(bin, "ln"),
      `#!/bin/sh
if [ "$UPGRADE_FAULT" = link ] && [ "$3" = "$AEX_BIN_DIR/aex" ]; then
  [ "$(cat "$AEX_HOME/VERSION")" = "${fake.version}" ] && echo link > "$UPGRADE_MARKER"
  exit 30
fi
command -p ln "$@"
`,
      { mode: 0o755 },
    );
    const archive = join(dir, "electron.zip");
    await writeFile(join(dir, "electron"), "browser");
    execFileSync("zip", ["-q", archive, "electron"], { cwd: dir });
    const bytes = await readFile(archive);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await copyFile(
      join(scripts, "install-scenes.sh"),
      join(scenes, "install-scenes.sh"),
    );
    await writeFile(
      join(scenes, "electron.sha256"),
      `${digest}  electron-v1.0.0-${target}.zip\n`,
    );
    const zip = join(dir, "release.zip");
    execFileSync("zip", ["-qr", zip, "aex-kit"], { cwd: join(dir, "release") });
    fake.zip = await readFile(zip);

    const sessionId = "s-before-upgrade";
    const folders = sessionFolders(sessionId, kit);
    const agent = { name: "notes", version: "1.0.0", sha256: "a".repeat(64) };
    const agentSource = join(dir, "notes.axe");
    await makeSessionFolders(folders);
    await writeSessionMeta(folders, { sessionId, agent, source: agentSource });
    await promptSavedSession(
      folders,
      { sessionId, events: [], resumed: false },
      "remember the first run",
    );
    const events = await readSessionLog(folders);
    expect(events.some((event) => event.payload.type === "turnEnd")).toBe(true);
    const checkpoint = join(folders.stateRoot, "checkpoint");
    const attachment = join(folders.filesRoot, "artifact");
    await writeFile(checkpoint, "saved state", { mode: 0o600 });
    await writeFile(attachment, "saved file");
    await symlink("artifact", join(folders.filesRoot, "link"));

    const installerEnv = {
      HOME: dir,
      AEX_HOME: kit,
      AEX_BIN_DIR: bin,
      UPGRADE_MARKER: marker,
      XDG_CACHE_HOME: join(dir, "cache"),
      TEST_ELECTRON_ZIP: archive,
      REAL_CP: realCp,
      REAL_NODE: realNode,
      PATH: `${bin}:${process.env.PATH}`,
    };
    const install = (fault = "") =>
      runUpgrade({
        platformUrl: platform,
        env: { ...installerEnv, UPGRADE_FAULT: fault },
      });
    return {
      install,
      installerEnv,
      source,
      archive,
      bytes,
      folders,
      events,
      checkpoint,
      attachment,
      agent,
      agentSource,
      sessionId,
    };
  }

  test("installing through a symlink keeps sessions out of the download", async () => {
    // Copying the link itself would write saved sessions into the download.
    const { source, installerEnv, folders, events } = await installerFixture();
    const alias = join(dir, "alias");
    await symlink(source, alias);
    execFileSync("bash", [join(alias, "install.sh")], { env: installerEnv });
    expect(await readdir(source)).not.toContain("sessions");
    expect(await readSessionLog(folders)).toEqual(events);
  });

  for (const fault of ["copy", "activate", "interrupt", "link"]) {
    test(`the installer keeps the previous kit and session on ${fault} failure`, async () => {
      const { install, folders, events, checkpoint, attachment } =
        await installerFixture();
      await expect(install(fault)).rejects.toThrow(
        fault === "interrupt" ? "bash exited with status 143" : "bash exited",
      );
      expect(await readFile(marker, "utf8")).toBe(`${fault}\n`);
      expect(await readFile(join(kit, "VERSION"), "utf8")).toContain("aaaaaaa");
      expect(await readSessionLog(folders)).toEqual(events);
      expect(await readFile(checkpoint, "utf8")).toBe("saved state");
      expect(await readFile(attachment, "utf8")).toBe("saved file");
      expect(
        (await readdir(dir)).filter((name) => name.startsWith(".aex-")),
      ).toEqual([]);
    });
  }

  test("the installer leaves saved sessions alone on a corrupt download or live lock", async () => {
    const { install, archive, bytes, folders, events } =
      await installerFixture();
    await writeFile(archive, "corrupt download");
    await expect(install()).rejects.toThrow("bash exited");
    expect(await readFile(join(kit, "VERSION"), "utf8")).toContain("aaaaaaa");
    expect(await readSessionLog(folders)).toEqual(events);
    await writeFile(archive, bytes);
    const unlock = await lockSession(folders);
    try {
      await expect(install()).rejects.toThrow("bash exited");
      expect(await readFile(join(kit, "VERSION"), "utf8")).toContain("aaaaaaa");
    } finally {
      await unlock();
    }
  });

  test("the real installer preserves a resumable session and verifies the scene runtime", async () => {
    const {
      install,
      archive,
      events,
      folders,
      checkpoint,
      attachment,
      agent,
      agentSource,
      sessionId,
    } = await installerFixture();
    expect((await install()).status).toBe("installed");
    expect(await readFile(checkpoint, "utf8")).toBe("saved state");
    expect((await stat(checkpoint)).mode & 0o777).toBe(0o600);
    expect(await readFile(attachment, "utf8")).toBe("saved file");
    expect(await readlink(join(folders.filesRoot, "link"))).toBe("artifact");
    const backup = (await readdir(dir)).find((name) =>
      name.startsWith(".aex-backup."),
    );
    if (!backup) throw new Error("No previous kit backup");
    const backupSession = sessionFolders(sessionId, join(dir, backup, "kit"));
    expect(await readSessionLog(backupSession)).toEqual(events);

    const resumed = await chooseRunSession(
      { agent, source: agentSource, home: kit, resume: sessionId },
      { isTTY: false, ask: async () => "", say() {}, warn() {}, close() {} },
    );
    expect(resumed.events).toEqual(events);
    expect(await promptSavedSession(folders, resumed, "after upgrade")).toBe(
      "I remember: remember the first run | after upgrade",
    );
    const dist = join(kit, "aex/scenes/raw/dist");
    expect(await readFile(join(dist, "pixel.node"), "utf8")).toBe("binding");
    expect(await readFile(join(dist, "pixel.cjs"), "utf8")).toBe("presenter");
    expect(await readFile(join(dist, "electron"), "utf8")).toBe("browser");
    expect((await install()).status).toBe("up-to-date");
    // A newer kit with the same Electron pin can install from the verified cache.
    await writeFile(join(kit, "VERSION"), "0.1.0-aaaaaaa");
    await rm(archive);
    expect((await install()).status).toBe("installed");
  });

  test("is downloaded, unzipped, and its install.sh runs", async () => {
    const token = await login();
    expect(await upgrade()).toEqual({
      status: "installed",
      version: "0.2.0-bbbbbbb",
    });
    expect(fake.requests).toEqual([
      { method: "HEAD", authorization: `Bearer ${token}` },
      { method: "GET", authorization: `Bearer ${token}` },
    ]);
    expect(await readFile(marker, "utf8")).toBe(`installed ${kit}\n`);
    expect(await readdir(tmp)).toEqual([]);
  });

  test("the installer replaces the kit that was compared, by its resolved path", async () => {
    await login();
    await runUpgrade({
      platformUrl: platform,
      env: { AEX_HOME: `${kit}/../installed`, UPGRADE_MARKER: marker },
    });
    expect(await readFile(marker, "utf8")).toBe(`installed ${kit}\n`);
  });

  test("a failing installer fails the upgrade", async () => {
    await login();
    fake.zip = await buildZip("0.2.0-bbbbbbb", "exit 3");
    await expect(upgrade()).rejects.toThrow("bash exited with status 3");
    expect(await readdir(tmp)).toEqual([]);
  });

  test("a download that is not a zip fails the upgrade", async () => {
    await login();
    fake.zip = Buffer.from("not a zip");
    await expect(upgrade()).rejects.toThrow("unzip exited with status");
    expect(await readdir(tmp)).toEqual([]);
  });
});

describe("the login", () => {
  test("a 401 refreshes the token once and then succeeds", async () => {
    await login(false);
    fake.accepted = "never-the-stored-token";
    expect((await upgrade()).status).toBe("installed");
    expect(fake.refreshes).toBe(1);
    expect(fake.requests.map((r) => r.method)).toEqual(["HEAD", "HEAD", "GET"]);
    expect(fake.requests[1]?.authorization).toBe(`Bearer ${fake.accepted}`);
  });

  test("two 401s say to run `aex login`", async () => {
    await login(false);
    fake.rejectAll = true;
    await expect(upgrade()).rejects.toThrow("run `aex login`");
  });

  test("no stored login says to run `aex login` and sends nothing", async () => {
    await expect(upgrade()).rejects.toThrow("run `aex login`");
    expect(fake.requests).toEqual([]);
  });
});

describe("the faults that stay faults", () => {
  test("a missing release (503) is reported", async () => {
    await login();
    fake.status = 503;
    await expect(upgrade()).rejects.toThrow("no kit release");
    expect(fake.requests.map((r) => r.method)).toEqual(["HEAD"]);
  });

  test("a redirect to sign-in says to run `aex login`", async () => {
    await login();
    fake.status = 302;
    await expect(upgrade()).rejects.toThrow("sign-in page");
  });

  test.each([
    ["", "missing"],
    ["../../etc", "a path"],
    ["1.0 0", "a space"],
    [`1${"x".repeat(64)}`, "too long"],
  ])("the version header %p (%s) is refused before any download", async (header) => {
    await login();
    fake.header = header;
    await expect(upgrade()).rejects.toThrow("X-Aex-Kit-Version");
    expect(fake.requests.map((r) => r.method)).toEqual(["HEAD"]);
  });

  // The fake listens on localhost, so a refused URL elsewhere would never
  // reach it: a recording fetchImpl proves that nothing is sent at all.
  test.each([
    ["http://example.test", "plain http elsewhere"],
    ["http://localhost.example.test", "a host that only starts with localhost"],
    ["http://localhost@example.test", "localhost as the user part"],
    ["ftp://localhost", "a scheme that is not http"],
    ["not a url", "a URL that does not parse"],
  ])("the platform %p (%s) is refused before any request", async (platformUrl) => {
    await login();
    const sent: string[] = [];
    await expect(
      runUpgrade({
        platformUrl,
        env: env(),
        fetchImpl: recordingFetch(sent),
      }),
    ).rejects.toThrow("is not https");
    expect(sent).toEqual([]);
  });

  test("an upper-case HTTPS platform passes the scheme check", async () => {
    await saveCredentials("https://example.test", {
      kind: "oauth2",
      refreshToken: "refresh-0",
      accessToken: makeJwt(Date.now() + 10 * 60 * 1000, "stored"),
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const sent: string[] = [];
    await expect(
      runUpgrade({
        platformUrl: "HTTPS://example.test",
        env: env(),
        fetchImpl: recordingFetch(sent),
      }),
    ).rejects.toThrow("could not reach");
    expect(sent).toEqual(["HTTPS://example.test/aex/kit/download"]);
  });

  test("a folder with aex/ and VERSION but no aex/aex.mjs is not replaced", async () => {
    await login();
    await rm(join(kit, "aex", "aex.mjs"));
    await expect(upgrade()).rejects.toThrow("not an aex kit");
    expect(fake.requests).toEqual([]);
    expect(await readFile(join(kit, "VERSION"), "utf8")).toBe(
      "0.1.0-aaaaaaa\n",
    );
  });
});

describe("no kit", () => {
  test.each([
    [undefined, "unset"],
    ["", "empty"],
    ["  ", "only spaces"],
  ])("AEX_HOME %p (%s) is an npm install, told how to update with npm", async (home) => {
    await login();
    const sent: string[] = [];
    const result = await runUpgrade({
      platformUrl: platform,
      env: home === undefined ? {} : { AEX_HOME: home },
      fetchImpl: recordingFetch(sent),
    });
    expect(result).toEqual({ status: "no-kit" });
    expect(NPM_UPDATE_MESSAGE).toBe(
      "this aex was installed with npm. to update it, run:\n  npm i -g @5d-tech/aex-cli@latest",
    );
    expect(sent).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  // The message names AEX_HOME as given, spaces and all.
  test.each([
    ["a missing folder", false, ""],
    ["an existing folder with no aex/", true, ""],
    ["a missing folder with spaces around it", false, " "],
  ])("AEX_HOME set to %s says how to switch to npm", async (_, exists, pad) => {
    await login();
    const sent: string[] = [];
    const nowhere = join(dir, "nowhere");
    if (exists) await mkdir(nowhere);
    const home = `${pad}${nowhere}${pad}`;
    const result = await runUpgrade({
      platformUrl: platform,
      env: { AEX_HOME: home },
      fetchImpl: recordingFetch(sent),
    });
    expect(result).toEqual({ status: "aex-home-no-kit", path: home });
    expect(aexHomeNoKitMessage(home)).toBe(
      `AEX_HOME is set to ${home}, but there's no aex kit there.\n\nthe aex kit is deprecated. to switch to npm, run:\n  unset AEX_HOME\n  npm i -g @5d-tech/aex-cli\n\nthen remove AEX_HOME from your shell profile (~/.zshrc or similar)`,
    );
    expect(sent).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  test("a platform that is not https is still refused first", async () => {
    const sent: string[] = [];
    await expect(
      runUpgrade({
        platformUrl: "http://example.test",
        env: {},
        fetchImpl: recordingFetch(sent),
      }),
    ).rejects.toThrow("is not https");
    expect(sent).toEqual([]);
  });
});
