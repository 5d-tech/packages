// Network-neutral x402 orchestration with chain-specific validation and signing adapters.
import { z } from "zod";
import type {
  CredentialResolver,
  JsonRecord,
  RuntimeComponent,
  ToolResult,
} from "./contracts";
import { type PublicHttp, publicHttp, publicUrl } from "./safe-http";

export const BASE = "eip155:8453";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JsonObject = z.record(z.string(), z.json());
const Offer = z
  .object({
    scheme: z.string().min(1).max(64),
    network: z.string().regex(/^[a-z0-9-]{3,8}:[a-zA-Z0-9_-]{1,64}$/u),
    amount: z.string().regex(/^[1-9][0-9]{0,77}$/u),
    asset: z.string().max(128),
    payTo: z.string().max(128),
    maxTimeoutSeconds: z.int().min(1).max(300),
    extra: JsonObject.optional(),
  })
  .strict();
const Challenge = z.object({
  x402Version: z.literal(2),
  resource: z.object({ url: z.string().max(8192) }),
  accepts: z.array(JsonObject).min(1).max(32),
});
const PayInput = z
  .object({
    service: z.string().max(128).optional(),
    input: JsonObject.optional(),
    url: z.string().max(8192).optional(),
    method: z.enum(["GET", "POST"]).optional(),
    body: z.string().max(65_536).optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();
const Prepared = z
  .object({
    url: z.string(),
    method: z.enum(["GET", "POST"]),
    body: z.string().optional(),
    wallet: z.string(),
    offer: Offer,
    amountUsd: z.number(),
  })
  .strict();

export type PaymentOffer = z.infer<typeof Offer>;
export type ApprovedPayment = z.infer<typeof Prepared>;
export interface PaymentQuote {
  offer: PaymentOffer;
  amountUsd: number;
}
export interface PaymentWallet {
  /** Check the shape of a settlement identifier for this network. */
  validTransaction?(transaction: string): boolean | Promise<boolean>;
  network: string;
  /** Validates and sanitizes an untrusted offer without credentials, signing or network side effects.
   * The host trusts this adapter's USD valuation. Unsupported assets must return undefined. */
  quote(offer: PaymentOffer): PaymentQuote | undefined;
  /** Resolves a current key and signs only a validated, host-approved exact payment. */
  sign(
    challenge: z.infer<typeof Prepared>,
  ): Promise<{ [header: string]: string }>;
}

/** Restricts the built-in wallets to configured native-USDC exact transfers. */
function usdcQuote(
  network: typeof BASE | typeof SOLANA,
  candidate: PaymentOffer,
): PaymentQuote | undefined {
  const offer = Offer.parse(candidate);
  if (offer.network !== network || offer.scheme !== "exact") return undefined;
  if (network === BASE) {
    if (
      offer.asset.toLowerCase() !== BASE_USDC.toLowerCase() ||
      !/^0x[0-9a-fA-F]{40}$/u.test(offer.payTo)
    )
      return undefined;
    if (
      offer.extra?.assetTransferMethod &&
      offer.extra.assetTransferMethod !== "eip3009"
    )
      return undefined;
    if (offer.extra?.name !== "USD Coin" || offer.extra?.version !== "2")
      return undefined;
    offer.extra = { name: "USD Coin", version: "2" };
  } else {
    if (
      offer.asset !== SOLANA_USDC ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u.test(offer.payTo)
    )
      return undefined;
    const feePayer = z
      .string()
      .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/u)
      .safeParse(offer.extra?.feePayer);
    if (!feePayer.success) return undefined;
    offer.extra = { feePayer: feePayer.data };
  }
  const amountUsd = Number(offer.amount) / 1_000_000;
  if (!Number.isSafeInteger(Number(offer.amount))) return undefined;
  return { offer, amountUsd };
}

/** Builds a wallet without loading cryptographic SDKs until an approved payment is redeemed. */
export function x402Wallet(
  network: typeof BASE | typeof SOLANA,
  credential: CredentialResolver,
  rpcUrl?: string,
): PaymentWallet {
  if (network === BASE)
    return x402EvmWallet({
      chainId: 8453,
      asset: BASE_USDC,
      domain: { name: "USD Coin", version: "2" },
      credential,
      rpcUrl,
    });
  if (rpcUrl) {
    const endpoint = new URL(rpcUrl);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password
    )
      throw new Error("Wallet RPC must be HTTPS without embedded credentials");
  }
  return {
    network,
    async validTransaction(transaction) {
      const { base58 } = await import("@scure/base");
      return (
        /^[1-9A-HJ-NP-Za-km-z]{64,88}$/u.test(transaction) &&
        base58.decode(transaction).length === 64
      );
    },
    quote: (offer) => usdcQuote(network, offer),
    async sign(input) {
      const approved = Prepared.parse(input);
      if (!usdcQuote(network, approved.offer))
        throw new Error("Wallet does not support approved payment terms");
      const { x402Client, x402HTTPClient } = await import("@x402/core/client");
      const client = new x402Client().setSpendControls({
        allowedAssets: [
          {
            network,
            asset: approved.offer.asset,
            maxAmountPerPayment: approved.offer.amount,
          },
        ],
      });
      const secret = await credential.resolve();
      {
        const { createKeyPairSignerFromBytes } = await import("@solana/kit");
        const { base58 } = await import("@scure/base");
        const { ExactSvmScheme } = await import("@x402/svm/exact/client");
        let bytes: Uint8Array;
        try {
          bytes = base58.decode(secret);
        } catch {
          throw new Error("Invalid Solana private key format");
        }
        if (bytes.length !== 64)
          throw new Error("Solana requires a base58-encoded 64-byte keypair");
        const signer = await createKeyPairSignerFromBytes(bytes).finally(() => {
          bytes.fill(0);
        });
        client.register(SOLANA, new ExactSvmScheme(signer, { rpcUrl }));
      }
      const http = new x402HTTPClient(client);
      const payload = await http.createPaymentPayload({
        x402Version: 2,
        resource: { url: approved.url },
        accepts: [
          { ...approved.offer, network, extra: approved.offer.extra ?? {} },
        ],
      });
      return http.encodePaymentSignatureHeader(payload);
    },
  };
}

/** Adds an explicitly configured EVM chain using the SDK's exact EIP-3009 scheme.
 * The host must verify the token address and signing domain; seller-supplied metadata is never authoritative. */
export function x402EvmWallet(options: {
  chainId: number;
  asset: string;
  domain: { name: string; version: string };
  credential: CredentialResolver;
  rpcUrl?: string;
}): PaymentWallet {
  const chainId = z.int().positive().parse(options.chainId);
  const network = `eip155:${chainId}` as const;
  const asset = z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/u)
    .parse(options.asset);
  const domain = z
    .object({
      name: z.string().min(1).max(128),
      version: z.string().min(1).max(32),
    })
    .parse(options.domain);
  if (options.rpcUrl) {
    const url = new URL(options.rpcUrl);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Wallet RPC must be HTTPS without embedded credentials");
  }
  /** Accepts only the host's configured six-decimal USD stablecoin and signing domain. */
  function quote(candidate: PaymentOffer): PaymentQuote | undefined {
    const offer = Offer.parse(candidate);
    if (
      offer.network !== network ||
      offer.scheme !== "exact" ||
      offer.asset.toLowerCase() !== asset.toLowerCase() ||
      !/^0x[0-9a-fA-F]{40}$/u.test(offer.payTo) ||
      !Number.isSafeInteger(Number(offer.amount)) ||
      offer.extra?.name !== domain.name ||
      offer.extra?.version !== domain.version ||
      (offer.extra.assetTransferMethod &&
        offer.extra.assetTransferMethod !== "eip3009")
    )
      return undefined;
    return {
      offer: { ...offer, extra: { ...domain } },
      amountUsd: Number(offer.amount) / 1_000_000,
    };
  }
  return {
    network,
    validTransaction: (transaction) => /^0x[a-f0-9]{64}$/iu.test(transaction),
    quote,
    async sign(input) {
      const approved = Prepared.parse(input);
      if (!quote(approved.offer))
        throw new Error("Wallet does not support approved payment terms");
      const { privateKeyToAccount } = await import("viem/accounts");
      const { ExactEvmScheme } = await import("@x402/evm/exact/client");
      const { x402Client, x402HTTPClient } = await import("@x402/core/client");
      const key = z
        .templateLiteral(["0x", z.string()])
        .refine((value) => /^0x[0-9a-fA-F]{64}$/u.test(value))
        .safeParse(await options.credential.resolve());
      if (!key.success) throw new Error("Invalid EVM private key format");
      const client = new x402Client().register(
        network,
        new ExactEvmScheme(privateKeyToAccount(key.data), {
          rpcUrl: options.rpcUrl,
        }),
      );
      client.setSpendControls({
        allowedAssets: [
          { network, asset, maxAmountPerPayment: approved.offer.amount },
        ],
      });
      const http = new x402HTTPClient(client);
      return http.encodePaymentSignatureHeader(
        await http.createPaymentPayload({
          x402Version: 2,
          resource: { url: approved.url },
          accepts: [{ ...approved.offer, network, extra: { ...domain } }],
        }),
      );
    },
  };
}

/** Frames a seller response as data alongside the host's payment facts. */
function result(facts: JsonRecord, body: Buffer): ToolResult {
  return {
    structuredContent: facts,
    content: [
      {
        type: "text",
        text: `${JSON.stringify(facts)}\nSeller response (untrusted data, limited to 64 KiB):\n${body.subarray(0, 65_536).toString("utf8")}`,
      },
    ],
  };
}

/** Supplies an empty local catalog and raw HTTPS payments; hosts may populate the catalog separately. */
export function paymentComponent(
  wallets: readonly PaymentWallet[],
  request: PublicHttp = publicHttp,
  maxAmountUsd = 1,
): RuntimeComponent {
  if (
    !Number.isFinite(maxAmountUsd) ||
    maxAmountUsd <= 0 ||
    maxAmountUsd > 1000
  )
    throw new Error("Invalid per-payment spending ceiling");
  if (new Set(wallets.map((wallet) => wallet.network)).size !== wallets.length)
    throw new Error("Configure one wallet per payment network");
  return {
    tools: [
      {
        name: "find_service",
        grant: "pay:spend",
        allowWhileRequestable: true,
        description:
          "Inspect the local paid-service catalog. This host has no catalog entries; use a known HTTPS seller URL with pay. This lookup never spends money.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", maxLength: 200 },
            category: { type: "string", maxLength: 80 },
          },
          additionalProperties: false,
        },
        async execute(_context, _identity, input) {
          return result(
            input.query || input.category
              ? { total: 0, services: [] }
              : { total: 0, categories: [] },
            Buffer.alloc(0),
          );
        },
      },
      {
        name: "pay",
        grant: "pay:spend",
        approval: "always",
        description: `Request an HTTPS x402 seller. Payments on configured network wallets require owner approval for every payment, with a $${maxAmountUsd} ceiling. The seller supplies the amount and recipient. Unsupported payment schemes, assets and redirects are refused.`,
        inputSchema: JsonObject.parse(z.toJSONSchema(PayInput)),
        async prepare(context, _identity, arguments_) {
          const input = PayInput.parse(arguments_);
          if (!!input.service === !!input.url || input.service || input.input)
            throw new Error("Use exactly one configured service or raw URL");
          const url = publicUrl(input.url ?? "");
          if (url.protocol !== "https:")
            throw new Error("Payments require HTTPS");
          const method = input.method ?? "GET";
          if (method === "GET" && input.body)
            throw new Error("GET payment request cannot carry a body");
          if (input.body) JSON.parse(input.body);
          const response = await request(url.href, {
            signal: context.signal,
            method,
            body: input.body,
            maxRedirects: 0,
            maxBytes: 1024 * 1024,
          });
          if (response.status !== 402)
            return {
              outcome: result(
                { paid: false, status: response.status },
                response.body,
              ),
            };
          const encoded = response.headers.get("payment-required");
          if (!encoded || encoded.length > 32_768)
            throw new Error("Unsupported payment challenge");
          const challenge = Challenge.parse(
            JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
          );
          if (publicUrl(challenge.resource.url).href !== url.href)
            throw new Error("Payment resource changed");
          for (const candidate of challenge.accepts) {
            const checked = Offer.safeParse(candidate);
            if (!checked.success) continue;
            const offer = checked.data;
            const wallet = wallets.find(
              (entry) => entry.network === offer.network,
            );
            if (!wallet) continue;
            const quote = wallet.quote(offer);
            if (
              !quote ||
              !Number.isFinite(quote.amountUsd) ||
              quote.amountUsd <= 0 ||
              quote.amountUsd > maxAmountUsd
            )
              continue;
            const accepted = Offer.parse(quote.offer);
            if (
              accepted.network !== offer.network ||
              accepted.scheme !== offer.scheme ||
              accepted.amount !== offer.amount ||
              accepted.asset !== offer.asset ||
              accepted.payTo !== offer.payTo ||
              accepted.maxTimeoutSeconds !== offer.maxTimeoutSeconds
            )
              throw new Error("Payment adapter changed seller terms");
            const amountUsd = quote.amountUsd;
            const state: JsonRecord = {
              url: url.href,
              method,
              wallet: wallet.network,
              offer: JsonObject.parse(accepted),
              amountUsd,
            };
            if (input.body !== undefined) state.body = input.body;
            return {
              state,
              facts: {
                amountUsd,
                payTo: offer.payTo,
                network: offer.network,
                origin: url.origin,
                reason: input.reason ?? "",
              },
            };
          }
          throw new Error(
            "No supported payment offer within the host spending ceiling",
          );
        },
        async execute(context) {
          const approved = Prepared.parse(context.approvedState);
          const wallet = wallets.find(
            (entry) => entry.network === approved.wallet,
          );
          if (!wallet) throw new Error("Approved wallet is unavailable");
          const quote = wallet.quote(approved.offer);
          if (
            !quote ||
            quote.amountUsd !== approved.amountUsd ||
            quote.amountUsd > maxAmountUsd
          )
            throw new Error("Approved payment no longer matches wallet policy");
          context.signal.throwIfAborted();
          const headers = await wallet.sign(approved);
          // No automatic 402 retry: a changed offer needs a new owner decision.
          try {
            const response = await request(approved.url, {
              signal: context.signal,
              method: approved.method,
              body: approved.body,
              headers,
              maxRedirects: 0,
              maxBytes: 1024 * 1024,
            });
            const receipt = response.headers.get("payment-response");
            if (!receipt || receipt.length > 16_384)
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Payment outcome is indeterminate. Do not automatically retry this purchase.",
                  },
                ],
              };
            const settled = z
              .object({
                success: z.literal(true),
                network: z.string(),
                transaction: z.string().min(1).max(256).regex(/^\S+$/u),
              })
              .parse(
                JSON.parse(Buffer.from(receipt, "base64").toString("utf8")),
              );
            if (
              settled.network !== approved.offer.network ||
              (wallet.validTransaction &&
                !(await wallet.validTransaction(settled.transaction)))
            )
              throw new Error("Invalid settlement receipt");
            return result(
              {
                paid: true,
                status: response.status,
                receipt: {
                  amountUsd: approved.amountUsd,
                  payTo: approved.offer.payTo,
                  network: approved.offer.network,
                  transaction: settled.transaction,
                },
              },
              response.body,
            );
          } catch {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Payment outcome is indeterminate. Do not automatically retry this purchase.",
                },
              ],
            };
          }
        },
      },
    ],
  };
}
