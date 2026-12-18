// Install only on explicit request. Never compile or download code during an agent run.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { appleAssets } from "./appleAssets";
import { installedRuntimes } from "./appleRuntime";
import { appleHome } from "./localGuest";

const defaultImage =
  "ghcr.io/5d-tech/silver/agrt@sha256:1a3fbd206e68b1e9f936713bd864a8cbc8d79f4527f53e983492aa53d8cfb590";

/** Commit a private staging directory. Only the catalog rename changes what a run sees.
 * Keep previous directories intact for runs that already selected them. */
export function activateAppleRuntime(
  home: string,
  stage: string,
  image: string,
) {
  const digest = /@sha256:([a-f0-9]{64})$/u.exec(image)?.[1];
  if (!digest || readFileSync(join(stage, "image"), "utf8").trim() !== image)
    throw new Error("Unexpected prepared Apple VM image.");
  const seed = join("images", digest);
  for (const file of [
    "aex-vz",
    "vmlinux",
    `${seed}.json`,
    `${seed}.receipt.json`,
    `${seed}.ext4`,
  ]) {
    const info = lstatSync(join(stage, file));
    if (!info.isFile() || !info.size)
      throw new Error("Incomplete Apple VM runtime.");
  }

  // Serialize only the catalog update. A process exit releases the descriptor lock.
  const lock = openSync(join(home, "install.lock"), "a", 0o600);
  try {
    const mac = process.platform === "darwin";
    execFileSync(
      mac ? "/usr/bin/lockf" : "flock",
      [mac ? "-t" : "-w", "30", "3"],
      {
        stdio: ["ignore", "ignore", "inherit", lock],
      },
    );
    const previous = installedRuntimes(home);
    const runtime = mkdtempSync(join(home, "runtime-"));
    try {
      for (const file of ["images", "image", "vmlinux", "aex-vz"])
        renameSync(join(stage, file), join(runtime, file));
      const next = [
        { digest, directory: basename(runtime) },
        ...previous.filter((entry) => entry.digest !== digest),
      ];
      const marker = join(stage, "installed");
      writeFileSync(marker, JSON.stringify(next), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      renameSync(marker, join(home, "installed"));
    } catch (error) {
      rmSync(runtime, { recursive: true, force: true });
      throw error;
    }
  } finally {
    closeSync(lock);
  }
}

/** Install from the CLI package, including a signed helper when packed on Apple silicon. */
export async function installAppleVm({
  kernel,
  image = defaultImage,
}: {
  kernel?: string;
  image?: string;
}) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("Apple VM installation needs Apple silicon.");
  const home = process.env.AEX_VZ_HOME ?? appleHome();
  if (!isAbsolute(home) || (kernel !== undefined && !isAbsolute(kernel)))
    throw new Error("Use absolute paths for AEX_VZ_HOME and --kernel.");
  if (!/^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/u.test(image))
    throw new Error("Use a multi-platform agrt image pinned by index digest.");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const info = await lstat(home);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error(
      "Use a private Apple VM directory owned by your user (mode 700).",
    );
  const stage = await mkdtemp(join(home, "install-"));
  try {
    await mkdir(join(stage, "network"));
    for (const { name, text } of await appleAssets())
      await writeFile(join(stage, name), text);
    const packaged = new URL("./aex-vz", import.meta.url);
    if (existsSync(packaged)) await copyFile(packaged, join(stage, "aex-vz"));
    execFileSync("/bin/bash", ["install.sh", image, kernel ?? ""], {
      cwd: stage,
      stdio: "inherit",
      env: { ...process.env, AEX_VZ_HOME: stage },
    });
    activateAppleRuntime(home, stage, image);
    console.log("Apple VM installed in " + home);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
