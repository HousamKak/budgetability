#!/usr/bin/env node
/**
 * Budgetability MCP server - LIVE Supabase edition (stdio).
 *
 * Signed in with SUPABASE_EMAIL / SUPABASE_PASSWORD, one user for the process.
 * The same tools are served over HTTP with per-user OAuth by http.ts.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startHAnnounce } from "./h-register.js";
import { startRegistryAnnouncer } from "./registry.js";
import { buildServer, SERVER_NAME, SERVER_VERSION, toolMetas } from "./tools.js";

const server = buildServer();
await server.connect(new StdioServerTransport());
console.error("budgetability-live MCP server running (stdio, Supabase backend)");

// Register with H exactly like comms-hub: announce the stdio launch spec to H's
// MCP registry on startup + on a TTL timer. H then spawns this server into every
// agent/terminal, and each spawned instance re-announces - so the entry stays
// `up` resiliently instead of dying with one standalone heartbeat process.
startHAnnounce(3600);

// Generic MCP registry announce (no-op unless MCP_REGISTRY_URL is set).
startRegistryAnnouncer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
  description:
    "Budgetability live MCP server - operates on the production Supabase backend as the signed-in user (RLS enforced). Budgets, expenses, plans, drafts, multi-currency wallet accounts and groups, allocations, savings goals, spreadsheet, forecast.",
  tags: ["budgetability", "budget", "finance", "supabase", "live"],
  env: [
    { name: "SUPABASE_EMAIL", required: true, description: "Budgetability account email" },
    { name: "SUPABASE_PASSWORD", required: true, secret: true, description: "Budgetability account password" },
    { name: "SUPABASE_URL", required: false, description: "Defaults to the production project" },
    { name: "SUPABASE_PUBLISHABLE_KEY", required: false, description: "Defaults to the production key" },
  ],
  tools: toolMetas,
});
