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

Use Apple silicon with Rosetta for Linux, an APFS home directory, Docker
with Buildx, jq and Zig. The npm release includes a signed ARM64 helper.
Kits and builds without that binary compile the packaged Swift and locked
Rust sources during installation. These builds require Xcode Command Line
Tools and a recent stable Rust toolchain. No repository checkout is needed.

```sh
aex apple-vm install
```

The installer downloads the pinned Kata Containers 3.32.0 ARM64 archive
(697 MB). It verifies the archive and the extracted kernel by SHA-256.
To use a trusted uncompressed ARM64 Linux Image and select your own release,
run the following command. The example uses the default OCI index.

```sh
aex apple-vm install --kernel /absolute/path/to/Image --image ghcr.io/5d-tech/silver/agrt@sha256:1a3fbd206e68b1e9f936713bd864a8cbc8d79f4527f53e983492aa53d8cfb590
```

A custom kernel needs built-in virtio PCI, block, network, console,
virtiofs, vsock, ext4, devtmpfs and binfmt_misc. The default home is
`~/.local/share/aex-vz`. Keep it private (mode 700), outside writable mounts.
For a custom location set `AEX_VZ_HOME` to an absolute directory for install
and run. `AEX_VZ_KERNEL` overrides the installed kernel at run time. Rerun
the installer to upgrade an old prototype installation.

The installer stages each helper, kernel, disk and receipt in a separate
private directory. It activates the complete set by replacing the `installed`
file in one rename. Concurrent installers serialize this step. Runs read
that file once and keep using the selected directory during upgrades.
The original flat layout still works. Older directories remain on disk so
that a run can finish starting after another install.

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
With no override, it uses the last activated runtime’s pinned index.
Both runtimes use the same index. The CLI verifies the saved index before
selecting the Linux image for each CPU. This also lets microsandbox 0.8.2
check the ARM64 digest directly. Use a prepared index digest to switch
releases. The Apple VM refuses tags, `local://`, unprepared images and
`--pull`. Native runs retain normal support for tags and local images.
Set `AEX_VZ_HOME=''` to return to the standard microsandbox configuration.

## Run

```sh
aex run ./agent.axe
aex run ./agent.axe --workspace . --mount "$HOME/data:/work/data"
aex run ./agent.axe --api-url http://127.0.0.1:11434/v1 --serve
```

Use the usual Agency profile, a configured PIC or a direct model server. For a service that needs a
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
unchanged. The default keeps the published release on Rosetta. Headless runs, `--yes`, forced Apple VMs,
explicit resumes and chat imports never select this path.

## Isolation and limits

- Without internet permission the VM has no NIC. For `network: "*"` or an
  internet grant, a private datagram socket carries Ethernet frames between
  Virtualization and microsandbox-network 0.8.3. Each VM has a separate
  userspace IPv4 stack with the public profile and multi-tenant restrictions.
  The stack filters private and host destinations, protects DNS against
  rebinding, and publishes no ports. It limits TCP to 128 connections and
  UDP to 64. Setup errors stop the launch. The helper has only the Apple
  virtualization entitlement.
- Separate virtio sockets carry control, Portal and service requests. For a
  direct provider the broker accepts only POST to `/v1/chat/completions` and
  `/v1/responses`. PIC sessions use the fixed protocol routes for models
  and `/rt/mcp`. Only the host-selected local PIC can use HTTP with a token.
  The broker fixes the upstream, filters headers, refuses redirects and
  replaces the placeholder with the token on the host. Agency must confirm
  that session files stay local.
- Each VM has eight model connections, four simultaneous requests, and
  separate limits of twelve Portal and two control connections. A model
  upload has a limit of 8 MiB and 30 seconds. The broker stops waiting after
  120 seconds without response data. Each received chunk restarts that timer.
- The staged bundle is read-only. The VM can write to session state, session
  files and directories you explicitly share with `--workspace` or `--mount`.
  Changes go directly to the host. CPU and memory requests still apply.
- Each project gets its own VirtioFS device. AEX mounts it with `nodev,nosuid`
  before launching the agent. Use absolute guest paths without symlink
  components. Avoid overlapping shares or covering runtime directories.
  The coding directory is `/workspace` or the first `--mount` destination.
  Older helpers need a fresh `aex apple-vm install` to share projects.
- Custom disk requests, chat imports and image pulls at
  launch are unsupported. This backend has not had a production security review.

On an FSKit volume that changes a file ID during rename, an immediate
read of the new path can return `ENOENT` for about a second. We observed
this in the Linux guest on a remote volume. The same check passed immediately
on APFS.

## Verify

Set `AEX_VZ_HOME` to the installation directory for the shell checks.
Run `bun cli/prototype/vz/project-smoke.ts` to boot an offline VM, check
workspace and extra mount writes, verify mount flags and reject a symlink
in the guest path.

Run `bun cli/prototype/vz/network-smoke.ts` to check both NIC modes with a
temporary local PIC. Only the public test fetches `https://example.com/`.
Both modes check credential substitution and exact runtime paths.

Run `bash cli/prototype/vz/check-disk.sh` to check disk integrity and
recovery after an interrupted boot. It uses a temporary sparse disk.

Run `bun cli/prototype/vz/smoke.ts /path/to/frame-foundry-0.4.0.axe`.
It uses a local mock provider, checks the network restrictions, opens a
Portal session and renders a small Cycles image with the bundled Blender.
The output goes to the new session's files directory. For a TLS test,
point `AEX_VZ_TEST_TLS` at a directory with a temporary `key.pem` and
`cert.pem` for 127.0.0.1. Set `NODE_EXTRA_CA_CERTS` to that cert for this
test process only. The test generates a disposable token.
