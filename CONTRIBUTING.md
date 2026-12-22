# Contributing

## Setup

Install Bun 1.3 or later and Node 22 or later. Clone the
[protocols repository](https://github.com/5d-tech/protocols) beside this one,
then install at the repository root:

```sh
git clone https://github.com/5d-tech/protocols.git ../protocols
bun install
```

`bun install` links `vendor/protocols` to `../protocols` (or to `PROTOCOLS`,
if you set it); the tests read the conformance vectors from it. What each
folder holds is in [AGENTS.md](AGENTS.md).

A change that needs a spec change too goes in both repositories, on branches
with the same name: CI clones protocols on that branch, so it tests the two
together.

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

- **This repository is public.** Anyone can read what you push, including
  branch names, commit messages and pull request text. Keep private
  repository names, internal ticket numbers (Linear issue IDs) and internal
  links out of all of them, and describe a change by what it does here.
- **The spec comes first.** A wire or format change lands in
  [5d-tech/protocols](https://github.com/5d-tech/protocols), spec and
  conformance vectors together. A change here then implements it against
  the protocols checkout beside this one, on a branch with the same name so
  CI tests the two together.
- **Never edit files under `vendor/`.**
- **Folders have their own rules.** `cli/`, `kit/` and some packages have an
  `AGENTS.md` that adds to the root one.

## License

Contributions are licensed under the [Apache License 2.0](LICENSE), the
license of this repository.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md).
