// The CLI owns the upstream session. Only its short-lived run bearer reaches the data plane.
import { z } from "zod";
import { getAccessToken } from "./rpcClient";
import type { LocalRuntimeSession } from "./runtimeSession";

const issued = z.object({
  session_id: z.string().min(1),
  run_token: z.string().min(1),
  expires_in: z.number().int().positive().max(86400),
  tokens_url: z.string().optional(),
  runtime_url: z.string().optional(),
  connectors: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .default([]),
  models: z
    .array(
      z.object({
        alias: z.string(),
        type: z.string(),
        model: z.string().optional(),
      }),
    )
    .default([]),
});

/** Open, rotate and close one profile's delegated run. A lost rotation never replays a model request. */
export async function openAgencyPic(
  platform: string,
  source: "models" | "context" | "both",
  connectorIds: string[],
  model?: string,
) {
  const url = new URL(platform);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error("Agency requires HTTPS or loopback");
  const base = url.origin + "/pic";
  const models = source !== "context";
  const context = source !== "models";
  const scope = [
    ...(models ? ["models:inference"] : []),
    ...(context ? ["runtime:tools"] : []),
  ].join(" ");
  async function post(
    body:
      | { op: "open"; scope: string; connector_ids: string[]; model?: string }
      | { op: "renew" | "close"; session_id: string },
  ) {
    const token = await getAccessToken(url.origin);
    const response = await fetch(base + "/sessions", {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        "Agency PIC session failed (HTTP " + response.status + ")",
      );
    }
    if (response.status === 204) return;
    const run = issued.safeParse(await response.json());
    if (
      !run.success ||
      run.data.tokens_url !== (models ? base + "/tokens" : undefined) ||
      run.data.runtime_url !== (context ? base : undefined)
    )
      throw new Error("Unexpected PIC session response");
    return run.data;
  }
  const opened = await post({
    op: "open",
    scope,
    connector_ids: connectorIds,
    model,
  });
  if (!opened) throw new Error("Missing Agency PIC session");
  const id = opened.session_id;
  type State =
    | { kind: "active"; run: z.infer<typeof issued> }
    | { kind: "unavailable" }
    | { kind: "closed" };
  let state: State = { kind: "active", run: opened };
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function schedule(seconds: number) {
    timer = setTimeout(() => {
      pending = renew();
    }, seconds * 750);
    timer.unref();
  }
  async function renew() {
    if (state.kind !== "active") return;
    const current = state;
    try {
      const run = await post({ op: "renew", session_id: id });
      if (state !== current) return;
      if (!run || run.session_id !== id) throw new Error("Missing renewal");
      state = { kind: "active", run };
      schedule(run.expires_in);
    } catch {
      if (state !== current) return;
      state = { kind: "unavailable" };
      console.warn(
        "Agency session renewal failed. Restart aex pic serve for Agency access.",
      );
    }
  }
  schedule(opened.expires_in);
  const session: LocalRuntimeSession = {
    chatSessionId: id,
    get runtimeToken() {
      if (state.kind !== "active")
        throw new Error("Agency session unavailable");
      return state.run.run_token;
    },
    runtimeUrl: base,
    tokensUrl: base + "/tokens",
    connectors: opened.connectors,
    resolvedModels: opened.models,
    grantedMemory: [],
    grantedPay: [],
    grantedUserSummary: [],
    grantedWeb: [],
    localFilesOnly: true,
  };
  return {
    session,
    async close() {
      if (state.kind === "closed") return;
      state = { kind: "closed" };
      clearTimeout(timer);
      await pending;
      await post({ op: "close", session_id: id });
    },
  };
}
