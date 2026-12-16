// Payment fixtures prove no signature precedes approval and no changed offer is paid automatically.
import { expect, test } from "bun:test";
import { z } from "zod";
import {
  BASE,
  BASE_USDC,
  type PaymentWallet,
  paymentComponent,
  SOLANA,
  x402Wallet,
} from "../src/payments";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import { identity, rtRequest } from "./adapter-support";

const payTo = "0x2222222222222222222222222222222222222222";
const offer = {
  scheme: "exact" as const,
  network: BASE,
  amount: "10000",
  asset: BASE_USDC,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { name: "USD Coin", version: "2" },
} satisfies Parameters<PaymentWallet["sign"]>[0]["offer"];

test("x402 stores the seller's terms and signs the approved request once", async () => {
  let signatures = 0;
  const calls: string[] = [];
  const wallet: PaymentWallet = {
    network: BASE,
    quote: (candidate) =>
      x402Wallet(BASE, {
        async resolve() {
          throw new Error("No credentials during quote");
        },
      }).quote(candidate),
    async sign(approved) {
      signatures++;
      expect(approved.offer.payTo).toBe(payTo);
      expect(approved.offer.amount).toBe("10000");
      return { "payment-signature": "test-payment" };
    },
  };
  const component = paymentComponent([wallet], async (url, options) => {
    calls.push(url);
    expect(options.maxRedirects).toBe(0);
    if (!options.headers)
      return {
        url,
        status: 402,
        body: Buffer.alloc(0),
        headers: new Headers({
          "payment-required": Buffer.from(
            JSON.stringify({
              x402Version: 2,
              resource: { url },
              accepts: [offer],
            }),
          ).toString("base64"),
        }),
      };
    expect(options.headers["payment-signature"]).toBe("test-payment");
    return {
      url,
      status: 200,
      body: Buffer.from("seller data"),
      headers: new Headers({
        "payment-response": Buffer.from(
          JSON.stringify({
            success: true,
            network: BASE,
            transaction: "transaction-id",
          }),
        ).toString("base64"),
      }),
    };
  });
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: component.tools,
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: ["pay:spend"],
  });
  const catalog = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "find_service",
        arguments: {},
      }),
    )
  ).json();
  expect(catalog.result.structuredContent.total).toBe(0);
  const pending = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "pay",
        arguments: {
          url: "https://seller.example/item",
          reason: "Get the report",
        },
      }),
    )
  ).json();
  const state = z.string().parse(pending.result.requestState);
  expect(signatures).toBe(0);
  expect((await runtime.control.approvals("person"))[0]?.facts).toMatchObject({
    payTo,
    amountUsd: 0.01,
    network: BASE,
  });
  await runtime.control.resolve("person", state, true);
  const response = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "pay",
        arguments: { url: "https://evil.example" },
        requestState: state,
      }),
    )
  ).json();
  expect(response.result.structuredContent).toMatchObject({
    paid: true,
    status: 200,
    receipt: { amountUsd: 0.01, payTo, network: BASE },
  });
  await runtime.fetch(
    rtRequest(run.token, "tools/call", {
      name: "pay",
      arguments: {},
      requestState: state,
    }),
  );
  expect(signatures).toBe(1);
  expect(calls).toEqual([
    "https://seller.example/item",
    "https://seller.example/item",
  ]);
});

test("payment ceiling and unsupported assets fail before signing", async () => {
  const wallet: PaymentWallet = {
    network: BASE,
    quote: (candidate) =>
      x402Wallet(BASE, {
        async resolve() {
          throw new Error("No credentials during quote");
        },
      }).quote(candidate),
    async sign() {
      throw new Error("Must never sign");
    },
  };
  let selected = { ...offer, amount: "1000001" };
  const tool = paymentComponent([wallet], async (url) => ({
    url,
    status: 402,
    body: Buffer.alloc(0),
    headers: new Headers({
      "payment-required": Buffer.from(
        JSON.stringify({
          x402Version: 2,
          resource: { url },
          accepts: [selected],
        }),
      ).toString("base64"),
    }),
  })).tools?.find((entry) => entry.name === "pay");
  if (!tool?.prepare) throw new Error("Missing pay preparation");
  const context = { signal: AbortSignal.timeout(5000), requestId: "test" };
  await expect(
    tool.prepare(
      context,
      { ...identity, runId: "run" },
      { url: "https://seller.example" },
    ),
  ).rejects.toThrow();
  selected = { ...offer, asset: "0x1111111111111111111111111111111111111111" };
  await expect(
    tool.prepare(
      context,
      { ...identity, runId: "run" },
      { url: "https://seller.example" },
    ),
  ).rejects.toThrow();
  await expect(
    tool.prepare(
      context,
      { ...identity, runId: "run" },
      { url: "http://seller.example" },
    ),
  ).rejects.toThrow("HTTPS");
});

test("official Base SDK signs with an unfunded fixture key; invalid Solana keys fail locally", async () => {
  const wallet = x402Wallet(BASE, {
    async resolve() {
      return `0x${"1".repeat(64)}`;
    },
  });
  const headers = await wallet.sign({
    url: "https://seller.example/item",
    method: "GET",
    wallet: BASE,
    offer,
    amountUsd: 0.01,
  });
  const encoded = z.string().parse(headers["PAYMENT-SIGNATURE"]);
  const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  expect(payload.x402Version).toBe(2);
  expect(payload.accepted.payTo).toBe(payTo);
  expect(JSON.stringify(payload)).not.toContain("1".repeat(64));
  const solana = x402Wallet(SOLANA, {
    async resolve() {
      return "not a valid key";
    },
  });
  await expect(
    solana.sign({
      url: "https://seller.example/item",
      method: "GET",
      wallet: SOLANA,
      offer: {
        ...offer,
        network: SOLANA,
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        payTo: "11111111111111111111111111111111",
        extra: { feePayer: "11111111111111111111111111111111" },
      },
      amountUsd: 0.01,
    }),
  ).rejects.toThrow("Solana private key");
});

test.each([
  "lost",
  "",
  "   ",
  "bad",
  "wrong-network",
])("uncertain settlement (%s) never reports a purchase or retries", async (transaction) => {
  let signed = 0;
  let sent = 0;
  const wallet = x402Wallet(BASE, {
    async resolve() {
      throw new Error("No signing");
    },
  });
  const tool = paymentComponent(
    [
      {
        ...wallet,
        async sign() {
          signed++;
          return { "payment-signature": "fixture" };
        },
      },
    ],
    async (url) => {
      sent++;
      if (transaction === "lost")
        throw new Error("connection lost after request");
      return {
        url,
        status: 200,
        body: Buffer.alloc(0),
        headers: new Headers({
          "payment-response": Buffer.from(
            JSON.stringify({
              success: true,
              network: transaction === "wrong-network" ? SOLANA : BASE,
              transaction:
                transaction === "wrong-network"
                  ? `0x${"a".repeat(64)}`
                  : transaction,
            }),
          ).toString("base64"),
        }),
      };
    },
  ).tools?.find((entry) => entry.name === "pay");
  if (!tool) throw new Error("Missing payment tool");
  const result = await tool.execute(
    {
      signal: AbortSignal.timeout(5000),
      requestId: "lost",
      approvedState: {
        url: "https://seller.example/item",
        method: "GET",
        wallet: BASE,
        amountUsd: 0.01,
        offer,
      },
    },
    { ...identity, runId: "run" },
    {},
  );
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("indeterminate");
  expect(signed).toBe(1);
  expect(sent).toBe(1);
});

test("a separately implemented network adapter supplies its own asset policy without changing orchestration", async () => {
  const network = "cosmos:fixture-1";
  const candidate = {
    scheme: "exact",
    network,
    asset: "fixture-usd",
    amount: "25",
    payTo: "fixture-recipient",
    maxTimeoutSeconds: 30,
  };
  let signatures = 0;
  const wallet: PaymentWallet = {
    network,
    quote(value) {
      if (
        value.network !== network ||
        value.asset !== "fixture-usd" ||
        value.payTo !== "fixture-recipient"
      )
        return undefined;
      return { offer: value, amountUsd: Number(value.amount) / 100 };
    },
    async sign(approved) {
      expect(approved.offer).toMatchObject(candidate);
      signatures++;
      return { "payment-signature": "fixture" };
    },
  };
  const component = paymentComponent([wallet], async (url, options) => ({
    url,
    status: options.headers ? 200 : 402,
    body: Buffer.alloc(0),
    headers: new Headers(
      options.headers
        ? {
            "payment-response": Buffer.from(
              JSON.stringify({
                success: true,
                network,
                transaction: "fixture-tx",
              }),
            ).toString("base64"),
          }
        : {
            "payment-required": Buffer.from(
              JSON.stringify({
                x402Version: 2,
                resource: { url },
                accepts: [candidate],
              }),
            ).toString("base64"),
          },
    ),
  }));
  const runtime = createRuntime({
    runtimeVersion: "2026-12-12",
    store: ephemeralRuntimeStore(),
    tools: component.tools,
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: [],
    requestable: ["pay:spend"],
  });
  const pending = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "pay",
        arguments: { url: "https://seller.example/item" },
      }),
    )
  ).json();
  expect(signatures).toBe(0);
  expect(
    (await runtime.control.approvals(identity.ownerId))[0]?.facts?.amountUsd,
  ).toBe(0.25);
  await runtime.control.resolve(
    identity.ownerId,
    pending.result.requestState,
    true,
  );
  const paid = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "pay",
        requestState: pending.result.requestState,
      }),
    )
  ).json();
  expect(paid.result.structuredContent.receipt.network).toBe(network);
  expect(signatures).toBe(1);
});

test("wallet receipt checks distinguish EVM hashes and Solana signatures", async () => {
  const key = {
    async resolve() {
      throw new Error("No signing");
    },
  };
  const evm = x402Wallet(BASE, key);
  const solana = x402Wallet(SOLANA, key);
  expect(await evm.validTransaction?.(`0x${"a".repeat(64)}`)).toBe(true);
  expect(await evm.validTransaction?.("0x00")).toBe(false);
  expect(await solana.validTransaction?.("1".repeat(64))).toBe(true);
  expect(await solana.validTransaction?.("1".repeat(65))).toBe(false);
});
