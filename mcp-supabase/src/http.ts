/**
 * Budgetability MCP over Streamable HTTP, for remote hosts like ChatGPT and
 * Claude.ai. Web-standard Request in, Response out, so the same handler runs
 * in a Supabase Edge Function (Deno) and in Node (http-node.ts, tests).
 *
 * Auth follows the MCP authorization spec with Supabase Auth's OAuth 2.1
 * server as the authorization server:
 *  - No or bad token: 401 with WWW-Authenticate pointing at this server's
 *    protected resource metadata, which names Supabase Auth.
 *  - The host runs the OAuth flow (the user signs in and approves on
 *    budgetability.app/oauth/consent) and comes back with an access token.
 *  - Each request runs as that token's user: queries carry the token, so
 *    row-level security limits them to that user's rows.
 *
 * Stateless: a fresh McpServer and transport per request, no sessions.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { clientForToken, requestContext, SUPABASE_URL, userIdForToken } from "./client.js";
import { buildServer } from "./tools.js";

const METADATA_SUFFIX = "/.well-known/oauth-protected-resource";

export type HttpOptions = {
  /** Public URL of the MCP endpoint, e.g. https://<ref>.supabase.co/functions/v1/mcp */
  resourceUrl?: string;
  /** OAuth authorization server (issuer). Defaults to Supabase Auth of SUPABASE_URL. */
  authorizationServer?: string;
};

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });
}

/** Token to user id, remembered briefly so each tool call skips the round trip to Auth. */
const TOKEN_TTL_MS = 5 * 60 * 1000;
const tokenCache = new Map<string, { userId: string; until: number }>();

async function resolveUser(token: string): Promise<string | null> {
  const now = Date.now();
  const hit = tokenCache.get(token);
  if (hit && hit.until > now) return hit.userId;
  const userId = await userIdForToken(token);
  if (!userId) {
    tokenCache.delete(token);
    return null;
  }
  if (tokenCache.size > 500) {
    for (const [k, v] of tokenCache) if (v.until <= now) tokenCache.delete(k);
  }
  tokenCache.set(token, { userId, until: now + TOKEN_TTL_MS });
  return userId;
}

export async function handleMcpRequest(req: Request, opts: HttpOptions = {}): Promise<Response> {
  const resourceUrl = (
    opts.resourceUrl ??
    process.env.MCP_RESOURCE_URL ??
    `${SUPABASE_URL}/functions/v1/mcp`
  ).replace(/\/$/, "");
  const authorizationServer = opts.authorizationServer ?? `${SUPABASE_URL}/auth/v1`;
  const metadataUrl = `${resourceUrl}${METADATA_SUFFIX}`;
  const path = new URL(req.url).pathname.replace(/\/$/, "");

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  // RFC 9728 protected resource metadata: tells the host where to sign in.
  if (path.endsWith(METADATA_SUFFIX)) {
    return jsonResponse({
      resource: resourceUrl,
      authorization_servers: [authorizationServer],
      bearer_methods_supported: ["header"],
      resource_name: "Budgetability",
      resource_documentation: "https://www.budgetability.app",
    });
  }

  const unauthorized = (error: string, description: string) =>
    jsonResponse({ error, error_description: description }, 401, {
      "WWW-Authenticate": `Bearer error="${error}", error_description="${description}", resource_metadata="${metadataUrl}"`,
    });

  const auth = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return unauthorized("invalid_request", "Sign in to Budgetability to use these tools");
  const token = match[1].trim();
  const userId = await resolveUser(token);
  if (!userId) return unauthorized("invalid_token", "The access token is invalid or expired");

  const client = clientForToken(token);
  return requestContext.run({ client, userId }, async () => {
    const server = buildServer({ remote: true });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return withCors(await transport.handleRequest(req));
    } finally {
      // JSON responses are complete here, so the per-request server can go.
      void server.close();
    }
  });
}
