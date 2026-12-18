// Outbound public HTTP with checked DNS, pinned sockets, no ambient credentials and fixed limits.
import { lookup } from "node:dns/promises";
import { type ClientRequest, request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { checkServerIdentity } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";

export interface PublicResponse {
  url: string;
  status: number;
  headers: Headers;
  body: Buffer;
}
export interface PublicRequest {
  signal: AbortSignal;
  method?: "GET" | "POST";
  body?: string;
  headers?: { [name: string]: string };
  maxBytes?: number;
  /** Checked before every hop; payments use zero redirects regardless. */
  allowHost?: (hostname: string) => Promise<boolean>;
  maxRedirects?: number;
}
export type PublicHttp = (
  url: string,
  options: PublicRequest,
) => Promise<PublicResponse>;

/** Accepts ordinary HTTP URLs without credentials, alternate schemes, zones or ambiguous ports. */
export function publicUrl(value: string): URL {
  if (value.length > 8192 || /\p{Cc}/u.test(value))
    throw new Error("Refused URL");
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hostname.includes("%")
  )
    throw new Error("Refused URL");
  // Avoid turning this capability into a scanner for arbitrary public TCP services.
  if (url.port && !["80", "443"].includes(url.port))
    throw new Error("Refused URL port");
  url.hash = "";
  return url;
}

/** Refuses special-use addresses, including private IPv4 hidden inside IPv6 transition forms. */
export function isPublicAddress(value: string): boolean {
  if (!ipaddr.isValid(value) || value.includes("%")) return false;
  const address = ipaddr.parse(value);
  if (address.kind() === "ipv4") return address.range() === "unicast";
  const bytes = address.toByteArray();
  const range = address.range();
  if (["ipv4Mapped", "rfc6052", "rfc6145", "6to4"].includes(range)) {
    const embedded = range === "6to4" ? bytes.slice(2, 6) : bytes.slice(12, 16);
    return isPublicAddress(embedded.join("."));
  }
  // RFC 8215 has several embedding layouts; refusing this translation prefix avoids ambiguity.
  if (
    bytes[0] === 0 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b
  )
    return false;
  return range === "unicast";
}

/** Waits for DNS without letting a stuck resolver outlive the caller's deadline. */
async function resolvePublic(
  hostname: string,
  signal: AbortSignal,
  resolve: (host: string) => Promise<{ address: string; family: number }[]>,
): Promise<string> {
  signal.throwIfAborted();
  const host = hostname.replace(/^\[|\]$/gu, "");
  if (ipaddr.isValid(host)) {
    if (!isPublicAddress(host)) throw new Error("Refused network address");
    return host;
  }
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error("HTTP request cancelled"));
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const addresses = await Promise.race([resolve(host), aborted]);
    if (
      !addresses.length ||
      addresses.length > 64 ||
      addresses.some((entry) => !isPublicAddress(entry.address))
    )
      throw new Error("Refused DNS address set");
    const first = addresses.find((entry) => entry.family === 4) ?? addresses[0];
    if (!first) throw new Error("No public address");
    return first.address;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Makes exactly one request to a checked address and verifies its actual peer before sending HTTP. */
async function hop(
  url: URL,
  address: string,
  options: PublicRequest,
  deadline: AbortSignal,
  dial: (options: RequestOptions) => ClientRequest,
  firstDeadline: number,
): Promise<PublicResponse> {
  const headers = new Headers({
    accept: "*/*",
    "accept-encoding": "gzip, deflate, br",
    "user-agent": "@pic-protocol/core/0.1",
  });
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (
      ![
        "content-type",
        "accept",
        "authorization",
        "mcp-protocol-version",
        "payment-signature",
        "x-payment",
      ].includes(name.toLowerCase())
    )
      throw new Error("Refused outbound header");
    headers.set(name, value);
  }
  if (options.body && !headers.has("content-type"))
    headers.set("content-type", "application/json");
  headers.set("host", url.host);
  const limit = options.maxBytes ?? 30 * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30 * 1024 * 1024)
    throw new Error("Invalid HTTP body limit");
  if (options.body && Buffer.byteLength(options.body) > 1024 * 1024)
    throw new Error("HTTP request body exceeds limit");
  return new Promise((resolve, reject) => {
    const request = dial({
      protocol: url.protocol,
      hostname: address,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? "GET",
      headers: Object.fromEntries(headers),
      agent: false,
      signal: deadline,
      maxHeaderSize: 16_384,
      rejectUnauthorized: true,
      servername: ipaddr.isValid(url.hostname.replace(/^\[|\]$/gu, ""))
        ? ""
        : url.hostname,
      checkServerIdentity: (
        _name: string,
        cert: Parameters<typeof checkServerIdentity>[1],
      ) => checkServerIdentity(url.hostname.replace(/^\[|\]$/gu, ""), cert),
    });
    const firstByte = setTimeout(
      () => request.destroy(new Error("HTTP first-byte timeout")),
      Math.max(1, firstDeadline - Date.now()),
    );
    firstByte.unref();
    request.once("error", (error) => {
      clearTimeout(firstByte);
      reject(error);
    });
    request.once("socket", (socket) => {
      socket.once(
        url.protocol === "https:" ? "secureConnect" : "connect",
        () => {
          const peer = socket.remoteAddress;
          if (
            !peer ||
            !isPublicAddress(peer) ||
            ipaddr.process(peer).toNormalizedString() !==
              ipaddr.process(address).toNormalizedString()
          ) {
            request.destroy(new Error("Refused connected address"));
            return;
          }
          request.end(options.body);
        },
      );
    });
    request.once("response", async (response) => {
      clearTimeout(firstByte);
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined)
          responseHeaders.set(
            key,
            Array.isArray(value) ? value.join(", ") : value,
          );
      }
      const status = response.statusCode ?? 502;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        resolve({
          url: url.href,
          status,
          headers: responseHeaders,
          body: Buffer.alloc(0),
        });
        return;
      }
      const encoding = responseHeaders.get("content-encoding")?.toLowerCase();
      const decoder =
        encoding === "gzip"
          ? createGunzip()
          : encoding === "deflate"
            ? createInflate()
            : encoding === "br"
              ? createBrotliDecompress()
              : undefined;
      if (encoding && encoding !== "identity" && !decoder) {
        response.destroy();
        reject(new Error("Unsupported HTTP content encoding"));
        return;
      }
      let wireBytes = 0;
      response.on("data", (chunk: Buffer) => {
        wireBytes += chunk.length;
        if (wireBytes > limit)
          response.destroy(new Error(`HTTP body exceeds ${limit} bytes`));
      });
      response.on("error", (error) => {
        decoder?.destroy(error);
        reject(error);
      });
      const source = decoder ? response.pipe(decoder) : response;
      let bytes = 0;
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of source) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > limit)
            throw new Error(`HTTP body exceeds ${limit} bytes`);
          chunks.push(buffer);
        }
        resolve({
          url: url.href,
          status,
          headers: responseHeaders,
          body: Buffer.concat(chunks, bytes),
        });
      } catch (error) {
        reject(error);
      } finally {
        decoder?.destroy();
        response.destroy();
      }
    });
  });
}

/** Fetches public data only; DNS and conversation host rules are checked anew at every redirect. */
export function createPublicHttp(
  transport: {
    resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
    dial?: (options: RequestOptions) => ClientRequest;
  } = {},
): PublicHttp {
  let active = 0;
  return async (value, options) => {
    if (active >= 8) throw new Error("Public HTTP concurrency limit reached");
    active++;
    try {
      const firstDeadline = Date.now() + 10_000;
      const signal = AbortSignal.any([
        options.signal,
        AbortSignal.timeout(60_000),
      ]);
      let url = publicUrl(value);
      const redirects = options.maxRedirects ?? 5;
      if (!Number.isInteger(redirects) || redirects < 0 || redirects > 5)
        throw new Error("Invalid redirect limit");
      for (let count = 0; count <= redirects; count++) {
        signal.throwIfAborted();
        if (options.allowHost && !(await options.allowHost(url.hostname)))
          throw new Error(
            `Host approval required for ${url.hostname}: ${url.href}`,
          );
        const address = await resolvePublic(
          url.hostname,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(1, firstDeadline - Date.now())),
          ]),
          transport.resolve ??
            ((host) => lookup(host, { all: true, verbatim: true })),
        );
        const response = await hop(
          url,
          address,
          options,
          signal,
          transport.dial ??
            (url.protocol === "https:" ? httpsRequest : httpRequest),
          firstDeadline,
        );
        if (![301, 302, 303, 307, 308].includes(response.status))
          return response;
        if (count === redirects || options.method === "POST" || options.headers)
          throw new Error("HTTP redirect refused");
        const location = response.headers.get("location");
        if (!location) throw new Error("HTTP redirect has no location");
        const next = publicUrl(new URL(location, url).href);
        if (url.protocol === "https:" && next.protocol !== "https:")
          throw new Error("HTTPS downgrade refused");
        url = next;
      }
      throw new Error("HTTP redirect limit exceeded");
    } finally {
      active--;
    }
  };
}
/** Production transport; embedders may supply transports only through trusted host construction. */
export const publicHttp = createPublicHttp();
