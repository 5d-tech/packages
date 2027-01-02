// One standalone listener owns the selected profile, terminal approvals and any upstream run.
import { randomUUID } from "node:crypto";
import { connectPic } from "@pic-protocol/core";
import { openAgencyPic } from "./agencyPic";
import {
  createTerminalApprovalSurface,
  startApprovalPolling,
} from "./approvalPoller";
import {
  getConfigValue,
  resolvePlatformUrl,
  runtimeConfigStore,
} from "./config";
import { listOwnedConnectors, resolveConnectorArgs } from "./connectors";
import { servePicSession, startLocalRuntime } from "./localRuntime";
import { createAuthenticatedAppClient } from "./rpcClient";
import { terminalSafeMetadata } from "./terminalText";

export interface ServeOptions {
  profile?: string;
  model?: string;
  port?: string;
  connector?: string[];
}

/** Open only explicitly selected services. Do not fall back to a billed profile. */
export async function startPicServer(options: ServeOptions) {
  const port = options.port ?? "8749";
  if (!/^\d{1,5}$/u.test(port) || Number(port) > 65535)
    throw new Error("Use a port between 0 and 65535");
  const name = options.profile ?? (await getConfigValue("pic"));
  const config = await (await runtimeConfigStore()).read();
  const profile = config.profiles.find((item) => item.name === name);
  const source = name === "agency" ? "both" : profile?.agency;
  if (!name || (!profile && source !== "both"))
    throw new Error(
      "Choose a configured profile with --profile or run aex setup",
    );
  if (source && !options.profile)
    throw new Error(
      "Select an Agency profile explicitly with --profile " + name,
    );
  const connectors = options.connector ?? [];
  if (connectors.length && source !== "both" && source !== "context")
    throw new Error("--connector requires Agency context");
  const platform = source ? await resolvePlatformUrl() : "";
  const selected = connectors.length
    ? resolveConnectorArgs(
        connectors,
        await listOwnedConnectors(createAuthenticatedAppClient(platform)),
      )
    : [];
  const upstream = source
    ? await openAgencyPic(
        platform,
        source,
        selected,
        source === "context" ? undefined : options.model,
      )
    : undefined;
  const conversationId = randomUUID();
  const listener = await (async () => {
    try {
      if (source === "both" && upstream) {
        const { session } = upstream;
        const run = await connectPic({
          modelsUrl: session.tokensUrl,
          runtimeUrl: session.runtimeUrl,
          get token() {
            return session.runtimeToken;
          },
          models: session.resolvedModels,
        });
        return await servePicSession(
          run,
          conversationId,
          [],
          session,
          Number(port),
        );
      }
      const provider = config.providers.find(
        (entry) =>
          entry.name ===
          (profile?.aliases.default?.provider ?? profile?.models),
      );
      const model =
        provider?.adapter === "ollama" && options.model?.startsWith("ollama:")
          ? options.model.slice(7)
          : options.model;
      return await startLocalRuntime({
        profile: name,
        port: Number(port),
        agentId: "aex-pic",
        conversationId,
        internet: false,
        interactive: Boolean(process.stdin.isTTY),
        grants: "none",
        model,
        upstream:
          upstream && source && source !== "both"
            ? {
                provides: source,
                session: upstream.session,
                platformUrl: platform,
              }
            : undefined,
      });
    } catch (error) {
      await upstream?.close();
      throw error;
    }
  })();
  const surface = createTerminalApprovalSurface();
  const stop =
    upstream && source !== "models"
      ? startApprovalPolling(
          createAuthenticatedAppClient(platform),
          upstream.session.chatSessionId,
          surface,
        )
      : listener.approvals(surface);
  let closing: Promise<void> | undefined;
  async function close() {
    stop();
    try {
      await listener.dispose();
    } finally {
      await upstream?.close();
    }
  }
  return {
    session: listener.session,
    name,
    source,
    close: () => (closing ??= close()),
  };
}

/** Print the shared access boundary and keep the server alive until the terminal stops it. */
export async function serve(options: ServeOptions) {
  const server = await startPicServer(options);
  try {
    const { session, name, source } = server;
    console.log(terminalSafeMetadata("PIC profile: " + name));
    console.log(
      "Any process on this computer can use all enabled models and tools without a key.",
    );
    if (source)
      console.log(
        "Agency: " +
          source +
          (source === "context"
            ? ""
            : " (shared account usage and spending limits apply)"),
      );
    for (const pin of session.resolvedModels)
      console.log(
        terminalSafeMetadata(
          "Model " + pin.alias + ": " + (pin.model ?? "unavailable"),
        ),
      );
    for (const connector of session.connectors)
      console.log(terminalSafeMetadata("Connector: " + connector.name));
    if (source && source !== "models")
      console.log(
        "Review Agency requests at " +
          new URL("/pic/manage", await resolvePlatformUrl()).href,
      );
    if (
      !process.stdin.isTTY &&
      session.connectors.length &&
      source !== "both" &&
      source !== "context"
    )
      console.warn("Local connector calls require an interactive terminal.");
    console.log("Model base URL: " + session.tokensUrl);
    console.log("Runtime MCP URL: " + session.runtimeUrl + "/mcp");
    await new Promise<void>((resolve) => {
      function stop() {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      }
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    await server.close();
  }
}
