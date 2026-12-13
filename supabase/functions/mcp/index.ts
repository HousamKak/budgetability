// Budgetability MCP for remote hosts (ChatGPT, Claude.ai), Streamable HTTP.
// The handler is bundled from mcp-supabase/src/http.ts by
// `npm run build:edge` in mcp-supabase; this file only serves it.
// Deploy with JWT verification off: the handler checks OAuth tokens itself,
// and discovery requests arrive without one.
import { handleMcpRequest } from "./mcp.bundle.mjs";

Deno.serve((req: Request) => handleMcpRequest(req));
