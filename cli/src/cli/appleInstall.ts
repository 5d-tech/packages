// Install only on explicit request. Never compile or download code during an agent run.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { appleAssets } from "./appleAssets";
import { appleHome } from "./localGuest";

const defaultImage =
  "ghcr.io/5d-tech/silver/agrt@sha256:1a3fbd206e68b1e9f936713bd864a8cbc8d79f4527f53e983492aa53d8cfb590";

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
    execFileSync("/bin/bash", ["install.sh", home, image, kernel ?? ""], {
      cwd: stage,
      stdio: "inherit",
      env: { ...process.env, AEX_VZ_HOME: stage },
    });
    console.log("Apple VM installed in " + home);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
