import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localGuestOptions } from "../../src/cli/localGuest";
import { buildGuestEnv, resolveProjectMounts } from "../../src/cli/run";

const root = await mkdtemp("/private/tmp/aex-project-");
try {
  const workspace = join(root, "project space");
  const extra = join(root, "extra");
  const bundleHostDir = join(root, "bundle");
  const session = ["state", "files"].map((name) => ({
    hostPath: join(root, name),
    guestPath: "/mnt/" + name,
  }));
  for (const path of [
    workspace,
    extra,
    bundleHostDir,
    ...session.map((m) => m.hostPath),
  ])
    await mkdir(path);
  await writeFile(join(workspace, "marker"), "host");
  const request = { workspace, mounts: [extra + ":/work/other $(false)"] };
  const projects = await resolveProjectMounts(request);
  const apiUrl = "http://127.0.0.1:11434/v1";
  const options = await localGuestOptions(
    { ...request, bundleOrDir: root, apiUrl, imageResolver: async () => null },
    { network: "none", env: { requires: [], target: "linux/amd64-glibc" } },
  );
  assert(options.sandboxFactory && options.image && options.appleVz);
  const spec = {
    name: "projects",
    env: {
      ...buildGuestEnv({ apiUrl, hasAuthSecret: false }),
      AEX_PROJECT_DIR: "/workspace",
    },
    mounts: [...projects, ...session],
    vcpus: 2,
    memoryMiB: 1024,
    image: options.image,
    insecure: false,
    pull: "if-missing" as const,
    hostPort: 0,
    guestPort: 8082,
    bundleGuestDir: "/mnt/bundle",
    bundleHostDir,
    internetOff: { allowedUrls: [apiUrl] },
  };
  const vm = await options.sandboxFactory(spec);
  try {
    await vm.shell(`set -eu
cd "$AEX_PROJECT_DIR"
test "$(cat marker)" = host
grep -q '^project0 /workspace virtiofs rw,nosuid,nodev' /proc/mounts
grep -q '^bundle /mnt/bundle virtiofs ro' /proc/mounts
printf guest > staged
mv staged saved
cat saved > '/work/other $(false)/copy'`);
    assert.equal(await readFile(join(workspace, "saved"), "utf8"), "guest");
    assert.equal(await readFile(join(extra, "copy"), "utf8"), "guest");
  } finally {
    await vm.kill();
  }
  await assert.rejects(
    options
      .sandboxFactory({
        ...spec,
        mounts: [
          ...projects,
          { hostPath: extra, guestPath: "/var/run/aex-test" },
          ...session,
        ],
      })
      .then((unexpected) => unexpected.kill()),
    /could not mount project/,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
