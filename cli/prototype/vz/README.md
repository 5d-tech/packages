# Run an x86-64 agent on Apple silicon

After setup, `aex run` reads the agent manifest to select the runtime.

| Agent target | Runtime on this Mac | Linux image |
| --- | --- | --- |
| Omitted | microsandbox | ARM64 |
| `linux/amd64-glibc` | Apple Virtualization with Rosetta | AMD64 |

The Apple backend creates a disposable VM for each run.
It uses Apple Virtualization directly. An ARM64 kernel boots a static ARM64
init process. Linux starts x86-64 programs through Apple's
[Linux binary translation](https://developer.apple.com/documentation/virtualization/running-intel-binaries-in-linux-vms).
The x86-64 image supplies the dynamic loader, glibc, agrt, Python and Bun.
The usual [guest profile](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md#54-the-linuxamd64-glibc-profile)
check runs before agent setup.

## Prepare once

Use an Apple silicon Mac with Linux translation available, Xcode Command Line
Tools, Docker with Buildx, jq, Zig, and an ARM64 Linux kernel in uncompressed Image format. The kernel
needs built-in virtio PCI, block, console, virtiofs, vsock, ext4, devtmpfs and
binfmt_misc. The local test used macOS 27, Zig 0.17.1 and Linux 6.18.58.
Use a kernel and image you trust. This prototype does not distribute either.

From the root of the packages repository, set these variables to absolute paths.
Use a private directory on APFS for `AEX_VZ_HOME`. Keep it outside any
writable project mount. The helper, kernel and disk receipt must be trusted.
For an older installation, rerun both setup scripts below.

```sh
export AEX_VZ_HOME="$HOME/.cache/aex-vz"
export AEX_VZ_KERNEL=/path/to/arm64/Image
bun install --frozen-lockfile
bun --filter aex-cli build
bash cli/prototype/vz/build.sh
bash cli/prototype/vz/prepare.sh ghcr.io/5d-tech/silver/agrt@sha256:1a3fbd206e68b1e9f936713bd864a8cbc8d79f4527f53e983492aa53d8cfb590
```

Use the digest of a trusted multi-platform `agrt` release. Preparation fetches
the OCI index and checks its SHA-256 digest. It exports the AMD64 image by
digest and uses a network-isolated ARM64 Debian builder pinned by digest
to create a sparse 6 GiB ext4 disk. Only this disk gets the boot files.
The shared Dockerfile stays unchanged. Docker is needed only for preparation.

Preparation records the AMD64 image reference, boot source hash and disk
digest. Before boot, the CLI checks the image and boot source hash against
that receipt. The helper requires an APFS clone beside the seed and verifies
its length, allocated ranges and contents with SHA-256. A changed disk or
a missing receipt stops the run. A person who can replace both the receipt
and the disk can change what boots.

The helper unlinks the clone as soon as the VM starts. macOS releases the
space when the VM closes. The next launch removes clones left by helpers
that stopped during boot. After changes to `init.c` or `guest.py`, update
`bootShim` in `appleVz.ts` with the SHA-256 of their concatenated contents
in that order, rebuild the CLI and prepare the disk again. Rebuild the
signed helper after changing `vm.swift`.

The CLI checks `--image`, then `AEX_IMAGE`, then the saved image setting.
With no override, it uses the last prepared index in `$AEX_VZ_HOME/image`.
Both runtimes use the same index. The CLI verifies the saved index before
selecting the Linux image for each CPU. This also lets microsandbox 0.8.2
check the ARM64 digest directly. Use a prepared index digest to switch
releases. The Apple VM refuses tags, `local://`, unprepared images and
`--pull`. Native runs retain normal support for tags and local images.
Unset `AEX_VZ_HOME` to return to the standard microsandbox configuration.

## Run

```sh
./cli/dist/aex.mjs run ./agent.axe --api-url http://127.0.0.1:11434/v1 --serve
```

Use a direct OpenAI-compatible model server. For a service that needs a
token use HTTPS and set `TOKENS_API_KEY` on the host. An explicit local URL
refers to the Mac. Treat that choice as permission for the agent to call the
selected model service. To test an unmarked agent under translation, add
`--apple-vz`. This option applies the same restrictions as automatic selection.

## Older Bun releases

For a registry release that requires AMD64 and internet access, terminal
chat can offer a separate ARM64 test run. This requires a direct Bun script
entrypoint, no setup command and no requirements beyond Bun. The CLI skips
signed archives, detected ELF files or native libraries, and archives larger
than 64 MiB compressed or expanded. These checks cannot prove portability.

Only explicit selection creates a temporary, revalidated copy without
`env.target`. It runs in native microsandbox as a local agent, with separate
session identity and local permission review. The verified archive stays
unchanged. The default is to stop. Headless runs, `--yes`, forced Apple VMs,
explicit resumes and chat imports never select this path.

## Isolation and limits

- There is no virtual NIC. The private virtio socket channels carry host
  control, loopback Portal traffic and one guest-initiated model route.
- The broker accepts POST to `/v1/chat/completions` and `/v1/responses` only.
  It fixes the upstream URL, drops guest headers, refuses redirects and
  substitutes the provider token on the host. The guest sees a placeholder.
- Each VM has eight model connections, four simultaneous requests, and
  separate limits of twelve Portal and two control connections. A model
  upload has a limit of 8 MiB and 30 seconds. The broker stops waiting after
  120 seconds without response data. Each received chunk restarts that timer.
- The staged bundle is read-only. Only the session's state and files
  directories are shared for writing. CPU and memory requests still apply.
- The prototype rejects general internet, project mounts, custom disk
  requests, chat imports and runtime profiles. A refusal stops the run. It does
  not implement the complete microsandbox policy or platform session flow.
  It has not had a production security review.

## Verify

Run `bash cli/prototype/vz/check-disk.sh` to check disk integrity and
recovery after an interrupted boot. It uses a temporary sparse disk.

Run `bun cli/prototype/vz/smoke.ts /path/to/frame-foundry-0.4.0.axe`.
It uses a local mock provider, checks the network restrictions, opens a
Portal session and renders a small Cycles image with the bundled Blender.
The output goes to the new session's files directory. For a TLS test,
point `AEX_VZ_TEST_TLS` at a directory with a temporary `key.pem` and
`cert.pem` for 127.0.0.1. Set `NODE_EXTRA_CA_CERTS` to that cert for this
test process only. The test generates a disposable token.
