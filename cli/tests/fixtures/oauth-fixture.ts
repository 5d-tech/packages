// Deterministic OAuth service shared by Bun tests and the shipped Node smoke check.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { authorizeConnectorOAuth } from "@pic-protocol/core/connector-oauth";
import { z } from "zod";
export const endpoint = "https://mcp.example/mcp";
export const issuer = "https://login.example";
export const redirectUrl = "http://127.0.0.1:43219/callback";

/** Models RFC9728 discovery, DCR and rotating refresh tokens; verifies PKCE at the token endpoint. */
export function fixture() {
  let challenge = "";
  let refreshes = 0;
  let exchanges = 0;
  let pkce = true;
  let metadataIssuer = issuer;
  const request: NonNullable<
    Parameters<typeof authorizeConnectorOAuth>[0]["fetch"]
  > = async (input, init) => {
    const url = new URL(input);
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    if (url.hostname === "mcp.example")
      return Response.json({
        resource: endpoint,
        authorization_servers: [issuer],
      });
    if (url.pathname.includes(".well-known"))
      return Response.json({
        issuer: metadataIssuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: pkce ? ["S256"] : undefined,
        authorization_response_iss_parameter_supported: true,
      });
    if (url.pathname === "/register") {
      const body = z
        .record(z.string(), z.json())
        .parse(JSON.parse(String(init?.body)));
      return Response.json(
        { ...body, client_id: "fixture-client" },
        { status: 201 },
      );
    }
    if (url.pathname === "/token") {
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("resource"), endpoint);
      if (body.get("grant_type") === "authorization_code") {
        exchanges++;
        assert.equal(
          createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url"),
          challenge,
        );
        assert.equal(body.get("code"), "approved-code");
      } else {
        refreshes++;
        assert.equal(body.get("refresh_token"), `refresh-${refreshes - 1}`);
      }
      return Response.json({
        token_type: "Bearer",
        access_token: `access-${refreshes}`,
        refresh_token: `refresh-${refreshes}`,
        expires_in: 3600,
      });
    }
    throw new Error(`Unexpected fixture path ${url.pathname}`);
  };
  return {
    request,
    get refreshes() {
      return refreshes;
    },
    get exchanges() {
      return exchanges;
    },
    noPkce() {
      pkce = false;
    },
    wrongIssuer() {
      metadataIssuer = "https://other.example";
    },
    async callback(url: URL) {
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.get("resource"), endpoint);
      challenge = url.searchParams.get("code_challenge") ?? "";
      const callback = new URL(
        url.searchParams.get("redirect_uri") ?? redirectUrl,
      );
      callback.searchParams.set("state", url.searchParams.get("state") ?? "");
      callback.searchParams.set("iss", issuer);
      callback.searchParams.set("code", "approved-code");
      return callback;
    },
  };
}
