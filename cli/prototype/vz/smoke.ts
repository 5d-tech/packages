// Exercise a real VM and an offline mock provider with the published Frame Foundry archive.
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { localGuestOptions } from "../../src/cli/localGuest";
import { runLocalAgent, type SandboxLike } from "../../src/cli/run";

const bundleOrDir = process.argv[2];
if (!bundleOrDir) throw new Error("Pass a verified Frame Foundry 0.4.0 file.");
const started = Date.now();
const seen: string[] = [];
const tlsDir = process.env.AEX_VZ_TEST_TLS;
const key = crypto.randomUUID();
const fake = Bun.serve({
  tls: tlsDir
    ? {
        key: Bun.file(join(tlsDir, "key.pem")),
        cert: Bun.file(join(tlsDir, "cert.pem")),
      }
    : undefined,
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    seen.push(new URL(req.url).pathname);
    return Response.json({
      mock: await req.text(),
      auth:
        req.headers.get("authorization") === `Bearer ${key}`
          ? "injected"
          : req.headers.has("authorization")
            ? "leaked"
            : "none",
    });
  },
});
const options = {
  bundleOrDir,
  apiUrl: `${tlsDir ? "https" : "http"}://127.0.0.1:${fake.port}/mock`,
  apiToken: tlsDir ? key : "",
  grants: "none",
  newSession: true,
  serve: true,
};
const apple = await localGuestOptions(options, {
  network: "none",
  env: { requires: [], target: "linux/amd64-glibc" },
});
const sandboxFactory = apple.sandboxFactory;
assert(sandboxFactory);
let guest: SandboxLike | undefined;
let files = "";
try {
  await runLocalAgent({
    ...apple,
    async sandboxFactory(spec) {
      const vm = await sandboxFactory(spec);
      guest = vm;
      files =
        spec.mounts.find((m) => m.guestPath === spec.env.FILES_ROOT)
          ?.hostPath ?? "";
      console.log("VM ready in", Date.now() - started, "ms");
      return vm;
    },
    async waitForShutdown() {
      assert(guest);
      console.log("Session open in", Date.now() - started, "ms");
      const probe = await guest.shell(`python3 - <<'PY'
import socket, urllib.request, urllib.error, json, os
for address in ("192.0.2.1", "10.0.0.1", "2001:db8::1"):
    try:
        socket.create_connection((address,443),timeout=1).close()
        raise AssertionError("unexpected network route")
    except OSError:
        pass
base=os.environ['TOKENS_URL']
assert base=="http://127.0.0.1:8083/v1"
for path in ["/other","/chat/completions?extra=1"]:
    try:
        urllib.request.urlopen(base+path,b"{}",timeout=5)
        raise AssertionError("unexpected model route")
    except urllib.error.HTTPError as e:
        assert e.code==403
assert os.environ["PIC_AUTH_TOKEN"]==os.environ["AGRT_AUTH_TOKEN"]
if ${tlsDir ? "True" : "False"}:
    assert os.environ["PIC_AUTH_TOKEN"]=="$MSB_AGRT_AUTH_TOKEN"
request=urllib.request.Request(base+"/chat/completions",b"{}",{"Authorization":"Bearer "+os.environ["PIC_AUTH_TOKEN"]})
with urllib.request.urlopen(request,timeout=5) as response:
    assert json.load(response)=={"mock":"{}","auth":"${tlsDir ? "injected" : "none"}"}
print("no direct egress, model route verified")
PY`);
      console.log(probe.stdout());
      assert.deepEqual(seen, ["/mock/chat/completions"]);
      const rendered = await guest.shell(
        `cd "$BUNDLE_ROOT" && HOME=/tmp LD_LIBRARY_PATH="$PWD/dist/lib" dist/blender-4.5.17-linux-x64/blender --background --factory-startup --disable-autoexec --threads 2 --python-exit-code 1 --python-expr 'import bpy; s=bpy.context.scene; s.render.engine="CYCLES"; s.cycles.samples=2; s.cycles.use_denoising=False; s.render.resolution_x=128; s.render.resolution_y=128; s.render.resolution_percentage=100; s.render.filepath="/mnt/files/vz-test.png"; bpy.ops.render.render(write_still=True)' 2>&1 | tail -12`,
      );
      console.log(rendered.stdout());
      assert(files);
      assert((await stat(join(files, "vz-test.png"))).size > 1000);
      console.log(
        "Rendered",
        join(files, "vz-test.png"),
        "in",
        Date.now() - started,
        "ms total",
      );
    },
  });
} finally {
  fake.stop(true);
}
