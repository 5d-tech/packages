// Exercise both NIC modes and local PIC credentials in disposable real VMs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { localGuestOptions } from "../../src/cli/localGuest";
import { buildGuestEnv, platformRuntimeSecret } from "../../src/cli/run";

const key = crypto.randomUUID();
const received: string[] = [];
const local = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    assert.equal(req.headers.get("authorization"), "Bearer " + key);
    received.push(new URL(req.url).pathname);
    return Response.json({ ok: true });
  },
});
const dir = await mkdtemp("/private/tmp/aex-network-");
try {
  const origin = "http://host.microsandbox.internal:" + local.port;
  const apiUrl = origin + "/tokens";
  const runtimeUrl = origin + "/rt";
  const authSecret = platformRuntimeSecret(apiUrl, runtimeUrl, key);
  const env = buildGuestEnv({ apiUrl, runtimeUrl, hasAuthSecret: true });
  const mounts = ["state", "files"].map((name) => ({
    hostPath: join(dir, name),
    guestPath: "/mnt/" + name,
  }));
  for (const mount of mounts) await mkdir(mount.hostPath);
  const bundleHostDir = join(dir, "bundle");
  await mkdir(bundleHostDir);
  for (const network of ["*", "none"] as const) {
    const options = await localGuestOptions(
      { bundleOrDir: dir },
      {
        network,
        env: { requires: [], target: "linux/amd64-glibc" },
      },
    );
    assert(options.sandboxFactory && options.image);
    const vm = await options.sandboxFactory({
      name: "smoke",
      env,
      authSecret,
      localRuntimePort: local.port,
      mounts,
      vcpus: 2,
      memoryMiB: 1024,
      image: options.image,
      insecure: false,
      pull: "if-missing",
      hostPort: 0,
      guestPort: 8082,
      bundleGuestDir: "/mnt/bundle",
      bundleHostDir,
      internetOff:
        network === "none" ? { allowedUrls: [apiUrl, runtimeUrl] } : undefined,
    });
    try {
      const result = await vm.shell(`python3 - <<'PY'
import json, os, socket, urllib.request, traceback
try:
    public = ${network === "*" ? "True" : "False"}
    assert ("eth0" in os.listdir("/sys/class/net")) == public
    token = os.environ["PIC_AUTH_TOKEN"]
    assert token == "$MSB_AGRT_AUTH_TOKEN"
    for name, path, data in [("PIC_URL", "/mcp", b"{}"), ("PIC_TOKENS_URL", "/models", None)]:
        req = urllib.request.Request(os.environ[name]+path, data, {"authorization":"Bearer "+token})
        with urllib.request.urlopen(req,timeout=3) as response:
            assert json.load(response)["ok"]
    if public:
        try:
            socket.create_connection(("172.16.0.1", ${local.port}),timeout=1).close()
            raise AssertionError("host reachable")
        except OSError:
            pass
        with urllib.request.urlopen("https://example.com/",timeout=8) as response:
            assert response.status == 200
    print("ok")
except Exception:
    traceback.print_exc()
PY`);
      assert.equal(result.stdout().trim(), "ok", result.stderr());
    } finally {
      await vm.kill();
    }
  }
  assert.deepEqual(received, [
    "/rt/mcp",
    "/tokens/models",
    "/rt/mcp",
    "/tokens/models",
  ]);
} finally {
  local.stop(true);
  await rm(dir, { recursive: true, force: true });
}
