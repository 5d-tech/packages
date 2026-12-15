// Bounded HTTP response readers shared by vendor adapters.
/** Reads an HTTP body with a fixed allocation ceiling. */
export async function boundedText(
  response: Response,
  limit: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit)
        throw new Error("Provider response exceeds byte limit");
      parts.push(chunk.value);
    }
    return Buffer.concat(parts, bytes).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
