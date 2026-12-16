// Serves an approved installation on its isolated browser origin.

import {
  buildSceneDocument,
  SCENE_DOCUMENT_CSP,
  SCENE_ENTRY_FILE_MAX_BYTES,
  SCENE_FILE_MAX_BYTES,
} from "@portal-protocol/core/v1";
import type { Page, Route } from "playwright-core";
import { HOST } from "./origins.ts";
export interface Asset {
  type: string;
  entry: boolean;
  text?: string;
  url?: string;
  token?: string;
  size?: number;
}

// Bound work in the CLI itself. Chromium can issue concurrent requests across many resources.
const fileTransfers = new WeakMap<
  Page,
  { lanes: Promise<void>[]; pending: number }
>();

/** Enforce the limit on decoded bytes, including responses without a Content-Length. */
export async function readAssetBody(
  response: Response,
  limit: number,
): Promise<Buffer | undefined> {
  if (
    (!response.headers.has("content-encoding") ||
      response.headers.get("content-encoding") === "identity") &&
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          return;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, size);
}
/** Serves only assets of the currently approved installation, including byte ranges. */
export async function serveAsset(
  page: Page,
  route: Route,
  allowedFile: (url: URL) => boolean,
  obtain: () => Promise<Asset | undefined> | Asset | undefined,
  lifetime?: AbortSignal,
) {
  const headers = {
    "content-security-policy": `${SCENE_DOCUMENT_CSP}; webrtc 'block'; frame-ancestors ${HOST}`,
    "x-dns-prefetch-control": "off",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
  const missing = () => route.fulfill({ status: 404, headers });
  if (route.request().method() !== "GET" || page.url() !== `${HOST}/`)
    return missing();
  const asset = await obtain();
  if (!asset) return missing();
  if (!asset.url) return deliver(asset);
  let pool = fileTransfers.get(page);
  if (!pool) {
    pool = {
      lanes: Array.from({ length: 4 }, () => Promise.resolve()),
      pending: 0,
    };
    fileTransfers.set(page, pool);
  }
  if (pool.pending >= 64) return route.fulfill({ status: 429, headers });
  pool.pending++;
  const previous = pool.lanes.shift();
  const finished = Promise.withResolvers<void>();
  pool.lanes.push(finished.promise);
  try {
    await previous;
    if (page.isClosed()) return;
    if (lifetime?.aborted) return route.abort();
    await deliver(asset);
  } finally {
    pool.pending--;
    finished.resolve();
  }

  /** Keep a transfer's slot until Chromium has received the response. */
  async function deliver(asset: Asset) {
    let body: string | Buffer | undefined = asset.text;
    let status = 200;
    const rangeHeaders = new Headers();
    if (asset.url) {
      const file = new URL(asset.url);
      if (!allowedFile(file)) return missing();
      const requestHeaders = new Headers();
      if (asset.token)
        requestHeaders.set("authorization", `Bearer ${asset.token}`);
      const range = await route.request().headerValue("range");
      if (!asset.entry && range) requestHeaders.set("range", range);
      const timeout = AbortSignal.timeout(30_000);
      const upstream = await fetch(file, {
        headers: requestHeaders,
        redirect: "error",
        signal: lifetime ? AbortSignal.any([timeout, lifetime]) : timeout,
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        const range = upstream.headers.get("content-range");
        return route.fulfill({
          status: upstream.status,
          headers:
            upstream.status === 416 && range
              ? { ...headers, "content-range": range }
              : headers,
        });
      }
      status = upstream.status;
      for (const name of ["accept-ranges", "content-range"]) {
        const value = upstream.headers.get(name);
        if (value && !asset.entry) rangeHeaders.set(name, value);
      }
      const limit = asset.entry
        ? SCENE_ENTRY_FILE_MAX_BYTES
        : SCENE_FILE_MAX_BYTES;
      body = await readAssetBody(
        upstream,
        Math.min(asset.size ?? limit, limit),
      );
      if (!body) return route.fulfill({ status: 413, headers });
    }
    if (body === undefined) return missing();
    return route.fulfill({
      status,
      headers: {
        ...headers,
        ...Object.fromEntries(rangeHeaders),
        "content-type": asset.entry ? "text/html; charset=utf-8" : asset.type,
      },
      body: asset.entry ? buildSceneDocument(body.toString()) : body,
    });
  }
}
