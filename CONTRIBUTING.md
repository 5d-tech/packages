# Contributing

## Setup

Install Bun 1.3 or later and Node 22 or later. Clone with the submodule,
then install at the repository root:

```sh
git submodule update --init
bun install
```

`vendor/protocols` is the
[protocols repository](https://github.com/5d-tech/protocols), pinned to a
commit; the tests read the conformance vectors from it. What each folder
holds is in [AGENTS.md](AGENTS.md).

The submodule's URL is relative (`../protocols.git`), so in a clone of a
fork it points at a `protocols` repository beside the fork. If you have not
forked protocols too, point it at the original before the update:

```sh
git submodule init
git config submodule.vendor/protocols.url https://github.com/5d-tech/protocols.git
git submodule update
```

## Before you open a pull request

```sh
bun run format        # Biome writes fixes, then the anti-slop gate runs
bun run typecheck
bun run test
bun run smoke:node    # when you change cli/ or a package aex bundles
```

CI runs the same checks, with `bun run format:check` instead of
`bun run format`.

## Rules

- **The spec comes first.** A wire or format change lands in
  [5d-tech/protocols](https://github.com/5d-tech/protocols), spec and
  conformance vectors together. A change here then moves the
  `vendor/protocols` pin and implements it.
- **Never edit files under `vendor/`.**
- **Folders have their own rules.** `cli/`, `kit/` and some packages have an
  `AGENTS.md` that adds to the root one.

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), the
license of this repository.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).
