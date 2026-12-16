# @axe-protocol/core

The TypeScript implementation of the axe agent file format. It parses and
validates `agent.json`, packs a source directory into an
agent file (`.axe`) with its lockfile, reads, checks and unpacks agent files,
and holds the agent ref rules (`@handle/name@version`). The
[`aex` CLI](https://github.com/5d-tech/protocols/tree/main/cli) is built on it.

The rules are in the specs, not here:

- [`axe/specs/file-format.md`](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md): `agent.json`,
  the `files` allowlist, the archive, the lockfile and the limits.
- [`axe/specs/README.md`](https://github.com/5d-tech/protocols/blob/main/axe/specs/README.md): the index of the axe specs.
- [`axe/specs/reference-agent.json`](https://github.com/5d-tech/protocols/blob/main/axe/specs/reference-agent.json): a reference manifest.

When this package and a spec disagree, the spec wins; fix the package.

## Install

The npm package is `@axe-protocol/core`. A package in this repository's Bun workspace
can depend on it with `"@axe-protocol/core": "workspace:*"`. It is TypeScript
source (`src/index.ts` is the entry); its runtime dependencies are `pako`
and `zod`.

The code in `src/` runs under Node 22 or later and under Bun. It uses only
`node:` modules, never Bun APIs, because `aex` ships as a Node program.

## Entry points

| Import | Contents |
|---|---|
| `@axe-protocol/core` | Everything below, and the rest of the format: manifest, pack, reader, validate, unpack, lockfile, walker and `files` filter, limits, skills, and the guest environment lists. |
| `@axe-protocol/core/refs` | The rules for agent names, handles and refs: `isValidAgentName`, `invalidAgentNameReason`, `isValidHandle`, `invalidHandleReason`, `normalizeHandle`, and the ref patterns. |
| `@axe-protocol/core/mcp-url` | `normalizeMcpHttpUrl`: the canonical form of an MCP server URL in a manifest. Has no Node dependency, so a browser can import it. |
| `@axe-protocol/core/model-capabilities` | `MODEL_TYPES`, `MODEL_CAPABILITIES`, `IMAGE_CAPABILITIES`, `SPEECH_CAPABILITIES` and the capabilities per model type. Has no dependency, so a browser can import it. |
| `@axe-protocol/core/request-schema` | `requestSchemaProblems` and `isRequestSchema`: is a document in the request schema profile of `rt://info` ([RuntimeMCP.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md#request-schemas))? Also the dialect and the keyword list. Has no Node dependency. |

The main parts of `@axe-protocol/core`:

| Area | Exports | Source |
|---|---|---|
| Manifest | `parseManifest`, `AgentManifestSchema`, `defaultModelSlot`, `nonDefaultModelAliases`, `modelAliasesOfType` | `src/manifest.ts` |
| Pack a directory | `packDirectory` (what `aex pack` runs: the bytes, their sha256 and size, and the exact `agent.json` text in the bundle), `assertFilesKeepReferences` | `src/bundle/pack-directory.ts` |
| Pack | `packBundle`, `packBundleTo`, `walkBundle`, `walkBundleWithDecisions`, `compileFilesFilter`, `compileGlob` | `src/bundle/pack.ts`, `src/lock/` |
| Lockfile | `buildLockfile`, `parseLockfile`, `serializeLockfile`, `hashBytes`, `hashFile` | `src/lock/lockfile.ts` |
| Read and check | `fileSource`, `memorySource`, `readDirectory`, `readEntryData`, `entryChunks` (one entry in chunks, with an optional size and SHA-256 check), `validateBundle`, `unpackBundle` | `src/bundle/reader.ts`, `src/bundle/validate.ts`, `src/unpack.ts` |
| Limits | `BUNDLE_LIMITS` and the `MAX_*` constants | `src/limits.ts` |
| Skills | `parseSkillFrontmatter`, `listBundleSkills`, `BUNDLE_SKILLS_ROOTS`, `parseSkillMetadata` | `src/skill-frontmatter.ts`, `src/bundle/skills.ts`, `src/skills.ts` |
| [Guest environment](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md#environment) | `PIC_VERSION`, `GUEST_ENV_REQUIRED`, `GUEST_ENV_OPTIONAL` | `src/runtime-env.ts` |

## Example

```ts
import { readFile } from "node:fs/promises";
import { fileSource, parseManifest, validateBundle } from "@axe-protocol/core";

// Parse and validate a manifest (throws with the reason when it is invalid).
const manifest = parseManifest(await readFile("my-agent/agent.json", "utf8"));

// Check an agent file: archive structure, limits, and every file's SHA-256.
const result = await validateBundle(fileSource("my-agent.axe"));
if (!result.ok) console.error(result.issues);
```

`aex` shows complete use: `cli/src/cli/pack.ts` packs a directory,
`cli/src/cli/check.ts` checks a file, and `cli/src/cli/init.ts` writes a
new source directory.

### Notes on the manifest

- `parseManifest` always returns `runtime.model` in the alias form. A
  manifest's single form (`{ "recommended": [...], "capabilities": [...] }`)
  becomes the `default` alias. `defaultModelSlot` reads it.
- An alias has a type: `llm` (the default), `systemone` (a typed-decision
  model), `image` (an image model, whose one capability is `edit`) or
  `speech` (a text-to-speech model, with the capabilities `instructions` and
  `timestamps`, and a `languages` list that the model must speak). For
  example:

  ```json
  "model": {
    "default": { "recommended": ["example/large-model"], "capabilities": ["tool_use"] },
    "fast": { "recommended": ["example/small-model"] },
    "triage": {
      "type": "systemone",
      "recommended": ["example/decision-model"],
      "description": "Routes each request and scores how urgent it is."
    }
  }
  ```

- A manifest in the shape before the reshape (`runtime.harness`,
  `runtime.capabilities`, `customConfig`, `harnessConfig`) still parses when
  `runtime.harness` is `custom`, and `parseManifest` returns the current
  shape. The legacy `angie` harness named the managed harness, which no
  longer exists, so `parseManifest` refuses it.
- `entrypoint` is required. A manifest without one fails with a message that
  says so.

## Test

Run these in this folder:

```sh
bun test           # unit tests, and the spec vectors below
bun run typecheck
```

The tests run the axe conformance files in [`axe/specs`](https://github.com/5d-tech/protocols/tree/main/axe/specs):
`model-block-vectors.json` (`src/model-block-vectors.test.ts`),
`skill-frontmatter-vectors.json` (`src/skill-frontmatter.test.ts`), and the archive
vectors of `file-format.md` (`src/bundle/pack.test.ts`, with the deflate
stream pinned in `src/bundle/deflate.test.ts`). No other parser in this
repository runs them yet.

## Rules for changes

- Write agent file bytes only through `src/bundle/deflate.ts`, so the same
  input packs to the same bytes under Node and Bun.
- A format change updates `axe/specs/file-format.md` and its vectors in the
  same change. A change to `src/limits.ts` is a policy change for every host
  that checks agent files.
