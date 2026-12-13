// The HTTP (OAuth) transport, end to end against the local fake Supabase:
// discovery metadata, the 401 challenge, and real tool calls as the token's user.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startFakeSupabase, TEST_USER_ID } from "./fake-supabase.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "dist", "http-node.js");
const PORT = 38471;
const BASE = `http://127.0.0.1:${PORT}/mcp`;

let backend;
let proc;

before(async () => {
  backend = await startFakeSupabase();
  assert.match(backend.url, /^http:\/\/127\.0\.0\.1:/, "tests must only ever use a local backend");
  const { PATH, SystemRoot, TEMP, TMP, USERPROFILE, HOME } = process.env;
  proc = spawn(process.execPath, [SERVER], {
    env: Object.fromEntries(
      Object.entries({
        PATH,
        SystemRoot,
        TEMP,
        TMP,
        USERPROFILE,
        HOME,
        PORT: String(PORT),
        SUPABASE_URL: backend.url,
        SUPABASE_PUBLISHABLE_KEY: "test-key",
        H_REGISTER: "0",
      }).filter(([, v]) => v !== undefined),
    ),
    stdio: ["ignore", "ignore", "pipe"],
  });
  await new Promise((resolve, reject) => {
    proc.stderr.on("data", (d) => String(d).includes("MCP over HTTP") && resolve());
    proc.on("exit", (code) => reject(new Error(`http server exited ${code}`)));
  });
});

after(async () => {
  proc?.kill();
  await backend?.stop();
});

test("discovery: protected resource metadata names Supabase Auth", async () => {
  const res = await fetch(`${BASE}/.well-known/oauth-protected-resource`);
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.equal(meta.resource, BASE);
  assert.deepEqual(meta.authorization_servers, [`${backend.url}/auth/v1`]);
});

test("no token or a bad token gets the 401 challenge, never data", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const auth of [undefined, "Bearer nope"]) {
    const res = await fetch(BASE, { method: "POST", body, headers: auth ? { ...headers, authorization: auth } : headers });
    assert.equal(res.status, 401);
    const challenge = res.headers.get("www-authenticate");
    assert.match(challenge, /^Bearer /);
    assert.ok(challenge.includes(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`));
  }
});

test("with a valid token: tools list, annotations, and calls run as that user", async () => {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(BASE), {
      requestInit: { headers: { Authorization: "Bearer test-token" } },
    }),
  );
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("add_expense"));
  assert.ok(!names.includes("upload_savings_goal_image"), "local file tools stay off the remote server");
  assert.equal(tools.find((t) => t.name === "list_accounts").annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === "add_expense").annotations.readOnlyHint, false);
  assert.equal(tools.find((t) => t.name === "delete_expense").annotations.destructiveHint, true);

  const created = await client.callTool({
    name: "create_account",
    arguments: { name: "Over HTTP", accountType: "cash", initialBalance: 40 },
  });
  assert.ok(!created.isError, created.content?.[0]?.text);
  const { id } = JSON.parse(created.content[0].text);
  const row = await backend.db.query(`SELECT user_id FROM accounts WHERE id = $1`, [id]);
  assert.equal(row.rows[0].user_id, TEST_USER_ID);

  const listed = await client.callTool({ name: "list_accounts", arguments: {} });
  const { accounts } = JSON.parse(listed.content[0].text);
  assert.ok(accounts.some((a) => a.id === id && a.balances.USD === 40));
  await client.close();
});
