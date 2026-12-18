// kit/install.sh, run directly with bash from an unzipped kit folder. The kit
// is deprecated, but an old kit runs this installer once more to get the last
// kit, so it still ships and keeps its tests.
//
// Real: bash, the installer, install-scenes.sh, unzip, a saved session written
// by a fresh Portal agent and resumed by another after the install. Faked:
// the two downloads (npm and the Electron zip, by stubs on PATH) and, for
// the failure cases, one `cp`, `node` or `ln` step. HOME is a temp folder.
//
// Accepts: a newer kit replaces the old one, keeps a resumable session with
//   its modes and links, backs up the old kit, and installs the scene runtime;
//   a second install with the same Electron pin uses the verified cache.
// Rejects, leaving the old kit and its session: a failed copy, activation,
//   interrupt or link; a corrupt Electron download; a live session lock; an
//   AEX_HOME inside the download, directly or through a symlink.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentClient, createFixtureAgent } from "@portal-protocol/core/v1";
import {
  chooseRunSession,
  openRunSession,
  type RunSession,
} from "../cli/src/cli/runSession";
import {
  lockSession,
  makeSessionFolders,
  readSessionLog,
  type SessionFolders,
  sessionFolders,
  writeSessionMeta,
} from "../cli/src/cli/sessionFolders";
import { rememberingTurn } from "../cli/tests/rememberingTurn";

const NEW_VERSION = "0.2.0-bbbbbbb";

let dir: string;
let kit: string;
let marker: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-install-test-")));
  kit = join(dir, "installed");
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  await writeFile(join(kit, "VERSION"), "0.1.0-aaaaaaa\n");
  marker = join(dir, "marker");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Runs a kit's install.sh with bash; resolves to its exit status. */
function runInstaller(script: string, env: Record<string, string>) {
  return spawnSync("bash", [script], { encoding: "utf8", env });
}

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

for (const alias of [false, true]) {
  test(`refuses an AEX_HOME inside the download${alias ? " through a symlink" : ""}`, async () => {
    // Staging beside a nested destination would copy the kit into itself.
    const script = join(kit, "install.sh");
    await copyFile(join(import.meta.dir, "install.sh"), script);
    const parent = join(kit, "nested");
    await mkdir(parent);
    const link = join(dir, "alias");
    if (alias) await symlink(parent, link);
    // Stop an unguarded installer before it can recursively copy the fixture.
    await writeFile(join(dir, "cp"), "#!/bin/sh\nexit 27\n", { mode: 0o755 });
    const result = runInstaller(script, {
      HOME: dir,
      PATH: `${dir}:${process.env.PATH}`,
      AEX_HOME: join(alias ? link : parent, "missing", "installed"),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("outside the downloaded kit");
    expect(await readdir(parent)).toEqual([]);
  });
}

describe("a newer kit over one with a saved session", () => {
  /** An unzipped newer kit, stubbed downloads, and a saved session in `kit`. */
  async function installerFixture() {
    const source = join(dir, "release", "aex-kit");
    const scenes = join(source, "aex/scenes");
    const assets = join(scenes, "pixel-platforms");
    const target = `${process.platform}-${process.arch}`;
    const bin = join(dir, "bin");
    await mkdir(bin);
    await mkdir(assets, { recursive: true });
    await writeFile(join(source, "VERSION"), NEW_VERSION);
    await writeFile(join(source, "aex/aex.mjs"), "");
    await writeFile(join(assets, `${target}.node`), "binding");
    await writeFile(join(assets, "pixel.cjs"), "presenter");
    await writeFile(join(assets, "NOTICE.pixel"), "notice");
    await copyFile(
      join(import.meta.dir, "install.sh"),
      join(source, "install.sh"),
    );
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
if [ "$INSTALL_FAULT" = copy ] && [ "$2" = "$AEX_HOME/sessions" ]; then
  echo copy > "$INSTALL_MARKER"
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
  case "$INSTALL_FAULT" in
    activate)
      [ ! -e "$AEX_HOME" ] && [ -f "$HOME"/.aex-backup.*/kit/VERSION ] && echo activate > "$INSTALL_MARKER"
      exit 28 ;;
    interrupt)
      "$REAL_NODE" "$@" || exit 29
      echo interrupt > "$INSTALL_MARKER"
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
if [ "$INSTALL_FAULT" = link ] && [ "$3" = "$AEX_BIN_DIR/aex" ]; then
  [ "$(cat "$AEX_HOME/VERSION")" = "${NEW_VERSION}" ] && echo link > "$INSTALL_MARKER"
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
      join(import.meta.dir, "install-scenes.sh"),
      join(scenes, "install-scenes.sh"),
    );
    await writeFile(
      join(scenes, "electron.sha256"),
      `${digest}  electron-v1.0.0-${target}.zip\n`,
    );

    const sessionId = "s-before-install";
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
      INSTALL_MARKER: marker,
      XDG_CACHE_HOME: join(dir, "cache"),
      TEST_ELECTRON_ZIP: archive,
      REAL_CP: realCp,
      REAL_NODE: realNode,
      PATH: `${bin}:${process.env.PATH}`,
    };
    const install = (fault = "") =>
      runInstaller(join(source, "install.sh"), {
        ...installerEnv,
        INSTALL_FAULT: fault,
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
    test(`keeps the previous kit and session on ${fault} failure`, async () => {
      const { install, folders, events, checkpoint, attachment } =
        await installerFixture();
      const { status } = install(fault);
      expect(status).not.toBe(0);
      if (fault === "interrupt") expect(status).toBe(143);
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

  test("leaves saved sessions alone on a corrupt download or live lock", async () => {
    const { install, archive, bytes, folders, events } =
      await installerFixture();
    await writeFile(archive, "corrupt download");
    expect(install().status).not.toBe(0);
    expect(await readFile(join(kit, "VERSION"), "utf8")).toContain("aaaaaaa");
    expect(await readSessionLog(folders)).toEqual(events);
    await writeFile(archive, bytes);
    const unlock = await lockSession(folders);
    try {
      expect(install().status).not.toBe(0);
      expect(await readFile(join(kit, "VERSION"), "utf8")).toContain("aaaaaaa");
    } finally {
      await unlock();
    }
  });

  test("preserves a resumable session and verifies the scene runtime", async () => {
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
    expect(install().status).toBe(0);
    expect(await readFile(join(kit, "VERSION"), "utf8")).toBe(NEW_VERSION);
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
    expect(await promptSavedSession(folders, resumed, "after install")).toBe(
      "I remember: remember the first run | after install",
    );
    const dist = join(kit, "aex/scenes/raw/dist");
    expect(await readFile(join(dist, "pixel.node"), "utf8")).toBe("binding");
    expect(await readFile(join(dist, "pixel.cjs"), "utf8")).toBe("presenter");
    expect(await readFile(join(dist, "electron"), "utf8")).toBe("browser");
    // A newer kit with the same Electron pin installs from the verified cache.
    await writeFile(join(kit, "VERSION"), "0.1.0-aaaaaaa");
    await rm(archive);
    expect(install().status).toBe(0);
  });
});
