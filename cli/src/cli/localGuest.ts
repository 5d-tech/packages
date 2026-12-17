// Choose an architecture only for the opt-in Apple silicon installation.
// Microsandbox 0.8.2 needs a platform digest when a multi-platform index is pinned.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentManifest } from "@axe-protocol/core";
import { z } from "zod";
import { runtimeDirectory } from "./appleRuntime";
import { resolveConfiguredImage } from "./config";
import type { RunLocalAgentOptions } from "./run";

type Host = { platform: string; arch: string; home?: string; kernel?: string };
type Guest = "default" | "arm64" | "amd64";

/** The packaged installer enables automatic selection only after setup succeeds. */
export function appleHome() {
  return join(homedir(), ".local", "share", "aex-vz");
}

/** Read only host configuration when choosing the backend. */
function currentHost(): Host {
  const home =
    process.env.AEX_VZ_HOME ??
    (process.platform === "darwin" &&
    process.arch === "arm64" &&
    existsSync(join(appleHome(), "installed"))
      ? appleHome()
      : undefined);
  return {
    platform: process.platform,
    arch: process.arch,
    home,
    kernel: process.env.AEX_VZ_KERNEL,
  };
}

/** The host opts in. An agent can request an ABI but cannot enable a VM backend. */
export function localGuest(
  target: AgentManifest["env"]["target"],
  forced: boolean,
  host: Host = currentHost(),
): Guest {
  if (host.platform !== "darwin" || host.arch !== "arm64") {
    if (forced) throw new Error("--apple-vz needs Apple silicon.");
    return "default";
  }
  if (!forced && !host.home) return "default";
  if (
    !host.home ||
    !isAbsolute(host.home) ||
    (host.kernel !== undefined && !isAbsolute(host.kernel))
  )
    throw new Error(
      "Run aex apple-vm install. Use absolute paths for overrides.",
    );
  return forced || target === "linux/amd64-glibc" ? "amd64" : "arm64";
}

const indexSchema = z.object({
  schemaVersion: z.literal(2),
  manifests: z.array(
    z.object({
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
      platform: z
        .object({ os: z.string(), architecture: z.string() })
        .optional(),
    }),
  ),
});

/** Authenticate the cached index before following a descriptor in the same repository. */
export function platformImage(
  raw: Buffer,
  digest: string,
  repo: string,
  arch: "amd64" | "arm64",
) {
  if (createHash("sha256").update(raw).digest("hex") !== digest)
    throw new Error(
      "Prepared OCI index digest mismatch. Run aex apple-vm install.",
    );
  const index = indexSchema.parse(JSON.parse(raw.toString("utf8")));
  const matches = index.manifests.filter(
    ({ platform }) =>
      platform?.os === "linux" && platform.architecture === arch,
  );
  if (matches.length !== 1 || !matches[0])
    throw new Error(`Expected one Linux ${arch} image in the OCI index.`);
  return `${repo}@${matches[0].digest}`;
}

/** Read the pinned image chosen by the host, respecting normal CLI and config precedence. */
async function preparedImage(
  opts: RunLocalAgentOptions,
  root: string,
  arch: "arm64" | "amd64",
) {
  const configured =
    opts.image ?? (await (opts.imageResolver ?? resolveConfiguredImage)());
  const home = runtimeDirectory(root, configured);
  const ref =
    configured ?? (await readFile(join(home, "image"), "utf8")).trim();
  const match = /^(.+)@sha256:([0-9a-f]{64})$/u.exec(ref);
  if (!match?.[1] || !match[2] || ref.startsWith("local://")) {
    if (arch === "arm64") return { image: ref };
    throw new Error(
      "Apple VM needs a prepared multi-platform image pinned by index digest. Run aex apple-vm install.",
    );
  }
  const seed = join(home, "images", match[2]);
  const raw = await readFile(`${seed}.json`).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!raw) {
    if (arch === "arm64") return { image: ref };
    throw new Error(
      "No prepared Apple VM disk for this image. Run aex apple-vm install.",
    );
  }
  const image = platformImage(raw, match[2], match[1], arch);
  return { home, image, disk: `${seed}.ext4` };
}

/** Select once, before creating a session. Never retry a refused policy on a different backend. */
export async function localGuestOptions(
  opts: RunLocalAgentOptions,
  manifest: Pick<AgentManifest, "env" | "network">,
  host: Host = currentHost(),
): Promise<RunLocalAgentOptions> {
  if (opts.sandboxFactory) return opts;
  const { home, kernel } = host;
  const guest = localGuest(manifest.env.target, !!opts.appleVz, host);
  if (guest === "default" || !home) return opts;
  if (guest === "amd64") {
    const { checkApplePolicy, appleOptions } = await import("./appleVz");
    checkApplePolicy(opts, manifest);
    const {
      image,
      disk,
      home: runtime,
    } = await preparedImage(opts, home, guest);
    if (!disk || !runtime) throw new Error("Missing prepared Apple VM disk.");
    return appleOptions(
      { ...opts, image },
      runtime,
      kernel ?? join(runtime, "vmlinux"),
      disk,
    );
  }
  const { image } = await preparedImage(opts, home, guest);
  return { ...opts, image };
}
