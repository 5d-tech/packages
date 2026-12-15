// Credential stores for private files and environment references; secrets never enter config.
import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type {
  CredentialMetadata,
  CredentialResolver,
  CredentialStore,
} from "./contracts";
import {
  hasCode,
  readPrivate,
  storageKey,
  withFileLock,
  writePrivate,
} from "./storage";

const RECORD_MAX_BYTES = 32_768;
const Credential = z
  .object({
    reference: z.string().min(1).max(256),
    version: z.string().uuid(),
    updatedAt: z.iso.datetime(),
    secret: z.string().min(1).max(16_384),
  })
  .strict();
/** Rejects malformed secret records without exposing parser snippets in errors. */
function decodeCredential(text: string) {
  try {
    return Credential.parse(JSON.parse(text));
  } catch {
    throw new Error("Invalid credential record");
  }
}
/** Reads a bounded secret file without following symlinks or printing its contents. */
export async function credentialFromFile(path: string): Promise<string> {
  const text = await readPrivate(path, 16_384);
  if (text === undefined)
    throw new Error("Credential input file does not exist");
  const secret = text.trim();
  if (!secret) throw new Error("Credential input file is empty");
  return secret;
}
/** Keeps API keys in private files; callers explicitly choose filesystem protection. */
export function fileCredentialStore(options: {
  directory: string;
}): CredentialStore {
  /** Resolves a reference to its private record. */
  function path(reference: string): string {
    return join(options.directory, `${storageKey(reference)}.json`);
  }
  /** Parses a record without leaking its content on failure. */
  async function read(reference: string) {
    const text = await readPrivate(path(reference), RECORD_MAX_BYTES);
    if (text === undefined) return undefined;
    const record = decodeCredential(text);
    if (record.reference !== reference)
      throw new Error("Invalid credential record");
    const { secret, ...metadata } = record;
    return { secret, metadata };
  }
  return {
    read,
    async list() {
      let entries: string[];
      try {
        entries = await readdir(options.directory);
      } catch (error) {
        if (error instanceof Error && hasCode(error, "ENOENT")) return [];
        throw error;
      }
      if (entries.length > 1024)
        throw new Error("Credential store entry limit exceeded");
      const result: CredentialMetadata[] = [];
      for (const name of entries
        .filter((entry) => /^[a-f0-9]{64}\.json$/u.test(entry))
        .sort()) {
        const text = await readPrivate(
          join(options.directory, name),
          RECORD_MAX_BYTES,
        );
        if (text === undefined) continue;
        const record = decodeCredential(text);
        result.push({
          reference: record.reference,
          version: record.version,
          updatedAt: record.updatedAt,
        });
      }
      return result;
    },
    async write(reference, secret, expectedVersion) {
      const record = Credential.parse({
        reference,
        secret,
        version: randomUUID(),
        updatedAt: new Date().toISOString(),
      });
      return withFileLock(options.directory, async () => {
        const current = await read(reference);
        if ((current?.metadata.version ?? null) !== expectedVersion)
          throw new Error("Credential changed; reload before replacing it");
        const serialized = JSON.stringify(record);
        if (Buffer.byteLength(serialized) > RECORD_MAX_BYTES)
          throw new Error("Credential exceeds the file size limit");
        await writePrivate(path(reference), serialized);
        return {
          reference,
          version: record.version,
          updatedAt: record.updatedAt,
        };
      });
    },
    async remove(reference, expectedVersion) {
      await withFileLock(options.directory, async () => {
        const current = await read(reference);
        if (!current || current.metadata.version !== expectedVersion)
          throw new Error("Credential changed; reload before removing it");
        await rm(path(reference));
      });
    },
    bind(reference) {
      return {
        async resolve() {
          const value = await read(reference);
          if (!value)
            throw new Error(
              "Provider credential is missing; configure credentials first",
            );
          return value.secret;
        },
      };
    },
  };
}
/** Resolves an environment variable at call time, so rotation needs no reconfiguration. */
export function environmentCredential(name: string): CredentialResolver {
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/u.test(name))
    throw new Error("Invalid credential environment variable name");
  return {
    async resolve() {
      const secret = process.env[name];
      if (!secret || secret.length > 16_384)
        throw new Error(
          "Provider credential environment variable is missing or too large",
        );
      return secret;
    },
  };
}
