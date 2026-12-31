// Opt-in Apple Virtualization. Credentials use vsock in both network modes.
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { AgentManifest } from "@axe-protocol/core";
import { z } from "zod";
import { modelBase, modelBroker } from "./appleModel";
import {
  checkProjectPath,
  type RunLocalAgentOptions,
  type SandboxLike,
  type SandboxSpec,
} from "./run";

const reply = z.object({ out: z.string(), err: z.string(), code: z.number() });
const mountProjects = `/usr/local/bin/python3 -I - <<'PYTHON'
import ctypes, json, os
libc = ctypes.CDLL(None, use_errno=True)
MS_NOSUID, MS_NODEV = 2, 4
for index, path in enumerate(json.loads(os.environ["AEX_PROJECT_PATHS"])):
    os.chdir("/")
    for name in path.split("/")[1:]:
        try:
            os.mkdir(name, 0o755)
        except FileExistsError:
            pass
        fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW)
        os.fchdir(fd)
        os.close(fd)
    tag = f"project{index}".encode()
    if libc.mount(tag, b".", b"virtiofs", MS_NOSUID | MS_NODEV, None):
        raise OSError(ctypes.get_errno(), "mount project")
PYTHON`;
const localModel = "http://127.0.0.1:8083/v1";

/** Refuse unsupported configurations before a session is minted or an image pulled. */
export function checkApplePolicy(
  opts: RunLocalAgentOptions,
  manifest: Pick<AgentManifest, "env" | "network">,
) {
  if (manifest.env.resources?.diskMiB !== undefined)
    throw new Error("Apple VM cannot guarantee a custom disk minimum.");
  if (opts.apiUrl !== undefined) modelBase(opts.apiUrl);
  if (opts.pull || opts.fromExport)
    throw new Error(
      "Apple VM uses a prepared disk. Omit --pull and --from-export.",
    );
}

// SHA-256 of init.c followed by guest.py. The test checks this against the sources.
export const bootShim =
  "7fb0a695b17cc1cb7df76ab721aacbc08ee1011921967e04666bece3f4591419";

/** Check the host files before allocating a session. */
export async function appleOptions(
  opts: RunLocalAgentOptions,
  home: string,
  kernel: string,
  disk: string,
): Promise<RunLocalAgentOptions> {
  const receipt = await readFile(
    disk.replace(/\.ext4$/u, ".receipt.json"),
    "utf8",
  )
    .then((raw) =>
      z
        .object({
          image: z.literal(opts.image),
          shim: z.literal(bootShim),
          disk: z.string().regex(/^[0-9a-f]{64}$/u),
        })
        .parse(JSON.parse(raw)),
    )
    .catch(() => {
      throw new Error(
        "Missing or stale Apple VM disk receipt. Run aex apple-vm install again.",
      );
    });
  await Promise.all([
    access(disk),
    access(kernel),
    access(join(home, "aex-vz")),
  ]);
  if (opts.workspace || opts.mounts?.length) {
    await promisify(execFile)(join(home, "aex-vz"), ["--project-shares"], {
      env: {},
      timeout: 5000,
    }).catch(() => {
      throw new Error(
        "Apple VM project shares need an updated helper. Run aex apple-vm install again.",
      );
    });
  }
  return {
    ...opts,
    appleVz: true,
    sandboxFactory: (spec) => bootApple(home, kernel, disk, receipt.disk, spec),
  };
}

export function appleShares(
  spec: Pick<
    SandboxSpec,
    | "internetOff"
    | "mounts"
    | "localRuntimePort"
    | "env"
    | "diskMiB"
    | "guestPort"
  >,
) {
  const state = spec.mounts.at(-2);
  const files = spec.mounts.at(-1);
  const projects = spec.mounts.slice(0, -2);
  const { TOKENS_URL, PIC_TOKENS_URL, RT_URL, PIC_URL, AGENCY_RUNTIME_URL } =
    spec.env;
  const allowed = spec.internetOff?.allowedUrls;
  const expected = RT_URL ? [TOKENS_URL, RT_URL] : [TOKENS_URL];
  if (
    (allowed &&
      (allowed.length !== expected.length ||
        expected.some((url, i) => url !== allowed[i]))) ||
    PIC_TOKENS_URL !== TOKENS_URL ||
    AGENCY_RUNTIME_URL !== RT_URL ||
    PIC_URL !== RT_URL ||
    (spec.localRuntimePort !== undefined && !RT_URL) ||
    spec.guestPort !== 8082
  )
    throw new Error("Unsupported Apple VM service or network policy.");
  if (spec.diskMiB !== undefined)
    throw new Error("Apple VM cannot guarantee a custom disk minimum.");
  if (state?.guestPath !== "/mnt/state" || files?.guestPath !== "/mnt/files")
    throw new Error("Apple VM needs the state and files session folders.");
  if (spec.env.AEX_PROJECT_DIR !== projects[0]?.guestPath)
    throw new Error(
      "Apple VM project directory does not match the first share.",
    );
  const reserved = ["/rosetta", "/usr/local", "/init", "/guest.py"];
  for (const project of projects) {
    checkProjectPath(project.guestPath, reserved);
    reserved.push(project.guestPath);
  }
  return {
    session: [state.hostPath, files.hostPath],
    projects,
  };
}

/** One command per connection. Only a placeholder travels with the guest environment. */
function execute(
  dir: string,
  env: SandboxSpec["env"] | { AEX_PROJECT_PATHS: string },
  command: string,
) {
  return new Promise<{ stdout(): string; stderr(): string }>(
    (resolve, reject) => {
      const socket = createConnection(join(dir, "control"));
      socket.setTimeout(32000, () =>
        socket.destroy(new Error("Apple VM command timed out.")),
      );
      socket.on("error", reject);
      socket.on("close", () =>
        reject(new Error("Apple VM control channel closed.")),
      );
      socket.on("connect", () =>
        socket.write(`${JSON.stringify({ env, command })}\n`),
      );
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.length > 8 * 1024 * 1024) {
          socket.destroy(new Error("Apple VM output too large."));
          return;
        }
        if (!buffer.includes("\n")) return;
        socket.destroy();
        try {
          const { out, err, code } = reply.parse(JSON.parse(buffer));
          if (code !== 0)
            throw new Error(`Apple VM command failed with exit code ${code}`);
          resolve({ stdout: () => out, stderr: () => err });
        } catch (error) {
          reject(error);
        }
      });
    },
  );
}

/** Forward loopback traffic to the single guest Portal listener. */
function portalServer(dir: string) {
  const server = createServer((client) => {
    const guest = createConnection(join(dir, "portal"));
    guest.on("error", () => client.destroy());
    client.on("error", () => guest.destroy());
    client.on("close", () => guest.destroy());
    guest.on("close", () => client.destroy());
    client.pipe(guest).pipe(client);
  });
  server.maxConnections = 12;
  return server;
}

/** Bind the two endpoints before exposing the VM. Track active clients for teardown. */
async function listen(
  server: Server,
  address: { path: string } | { host: string; port: number },
  active: Set<Socket>,
) {
  server.on("connection", (socket) => {
    active.add(socket);
    socket.once("close", () => active.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
}

/** Clone the seed disk and wait for x86 user space to respond before handing back the sandbox. */
async function bootApple(
  home: string,
  kernel: string,
  seed: string,
  digest: string,
  spec: SandboxSpec,
): Promise<SandboxLike> {
  const shares = appleShares(spec);
  const runtime = spec.env.RT_URL;
  const model = modelBroker(
    modelBase(spec.env.TOKENS_URL),
    spec.authSecret,
    {},
    runtime
      ? { runtime: modelBase(runtime), localPort: spec.localRuntimePort }
      : undefined,
  );
  const rt = "http://127.0.0.1:8083/rt";
  const network = spec.internetOff ? "none" : "public";
  const env = {
    ...spec.env,
    TOKENS_URL: localModel,
    PIC_TOKENS_URL: localModel,
  };
  if (runtime) {
    env.RT_URL = rt;
    env.AGENCY_RUNTIME_URL = rt;
    env.PIC_URL = rt;
  }
  const active = new Set<Socket>();
  const dir = await mkdtemp("/private/tmp/aex-vz-");
  const portal = portalServer(dir);
  const shell = (cmd: string) => execute(dir, env, cmd);
  const lifetime = new AbortController();
  let stopped: Promise<void> = Promise.resolve();
  /** Reap the helper before removing the private sockets. */
  async function kill() {
    lifetime.abort();
    for (const server of [model, portal]) if (server.listening) server.close();
    for (const socket of active) socket.destroy();
    await stopped;
    await rm(dir, { recursive: true, force: true });
  }
  try {
    await listen(model, { path: join(dir, "model") }, active);
    await listen(portal, { host: "127.0.0.1", port: spec.hostPort }, active);
    const child = spawn(
      join(home, "aex-vz"),
      [
        kernel,
        seed,
        String(spec.vcpus),
        String(spec.memoryMiB),
        spec.bundleHostDir,
        ...shares.session,
        digest,
        network,
        ...shares.projects.map((project) => project.hostPath),
      ],
      {
        cwd: dir,
        env: {},
        stdio: ["pipe", "ignore", "pipe"],
        signal: lifetime.signal,
      },
    );
    let error = "";
    child.on("error", (err) => {
      error = err.message;
    });
    child.stderr.on("data", (chunk) => {
      error = (error + chunk.toString()).slice(-1024);
    });
    stopped = new Promise((resolve) => child.once("close", () => resolve()));
    for (let i = 0; i < 750; i++) {
      if (child.exitCode !== null || child.signalCode || !child.pid) break;
      await sleep(20);
      if (
        await shell("true").then(
          () => true,
          () => false,
        )
      ) {
        if (shares.projects.length) {
          await execute(
            dir,
            {
              AEX_PROJECT_PATHS: JSON.stringify(
                shares.projects.map((project) => project.guestPath),
              ),
            },
            mountProjects,
          ).catch(() => {
            throw new Error(
              "Apple VM could not mount project directories. Check the guest paths for symlinks or files.",
            );
          });
        }
        console.log(
          "Apple Virtualization ready (Rosetta, network " + network + ").",
        );
        return {
          shell,
          kill,
          async copyFromHost(src, dest) {
            // The entire staging directory is already mounted read-only.
            if (
              src !== join(spec.bundleHostDir, basename(src)) ||
              dest !== join(spec.bundleGuestDir, basename(src))
            )
              throw new Error("Unexpected Apple VM copy");
          },
          async write() {
            throw new Error("Apple VM does not support chat exports.");
          },
          async mkdir() {
            throw new Error("Apple VM does not support chat exports.");
          },
        };
      }
    }
    throw new Error(`Apple VM did not boot. ${error.replace(/[^ -~]/gu, " ")}`);
  } catch (error) {
    await kill();
    throw error;
  }
}
