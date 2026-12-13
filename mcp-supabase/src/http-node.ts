#!/usr/bin/env node
/**
 * Run the HTTP MCP endpoint locally under Node (tests and local trials).
 * Production runs the same handler in the Supabase Edge Function.
 *
 * Env: PORT (default 3840), MCP_RESOURCE_URL (default http://127.0.0.1:PORT/mcp),
 * plus SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY as for the stdio server.
 */
import { createServer } from "node:http";
import { handleMcpRequest } from "./http.js";

const port = Number(process.env.PORT ?? 3840);
const resourceUrl = process.env.MCP_RESOURCE_URL ?? `http://127.0.0.1:${port}/mcp`;

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(`http://127.0.0.1:${port}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const response = await handleMcpRequest(request, { resourceUrl });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
}).listen(port, "127.0.0.1", () => {
  console.error(`budgetability-live MCP over HTTP on ${resourceUrl}`);
});
