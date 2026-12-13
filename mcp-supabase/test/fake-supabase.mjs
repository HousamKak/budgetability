// A local stand-in for Supabase, so the built server can be tested end to end
// without ever touching production. It speaks just enough of the auth, PostgREST
// and storage HTTP APIs for supabase-js, on top of PGlite (Postgres in WASM)
// running the repo's real migrations, triggers and check constraints.
//
// Not covered: row-level security, because PGlite connects as a superuser.
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";

const here = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(here, "..", "..", "supabase", "migrations");

export const TEST_USER_ID = "00000000-0000-4000-8000-000000000001";

const AUTH_STUB = `
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY,
    email text,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
    email_confirmed_at timestamptz,
    created_at timestamptz DEFAULT now()
  );
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '${TEST_USER_ID}'::uuid $$;
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN;
`;

const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;
const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier: ${s}`);
  return `"${s}"`;
};

/** Split on commas that aren't inside parentheses. */
function splitTop(s) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

function condition(col, expr) {
  const negated = expr.startsWith("not.");
  const body = negated ? expr.slice(4) : expr;
  const dot = body.indexOf(".");
  const op = body.slice(0, dot);
  const val = body.slice(dot + 1);
  let sql;
  switch (op) {
    case "eq":
      sql = `${ident(col)} = ${quote(val)}`;
      break;
    case "neq":
      sql = `${ident(col)} <> ${quote(val)}`;
      break;
    case "gt":
      sql = `${ident(col)} > ${quote(val)}`;
      break;
    case "gte":
      sql = `${ident(col)} >= ${quote(val)}`;
      break;
    case "lt":
      sql = `${ident(col)} < ${quote(val)}`;
      break;
    case "lte":
      sql = `${ident(col)} <= ${quote(val)}`;
      break;
    case "is":
      sql = `${ident(col)} IS ${val === "null" ? "NULL" : val.toUpperCase()}`;
      break;
    case "ilike":
      sql = `${ident(col)}::text ILIKE ${quote(val.replace(/\*/g, "%"))}`;
      break;
    case "in": {
      const items = splitTop(val.replace(/^\(|\)$/g, "")).map((v) => quote(v.replace(/^"|"$/g, "")));
      sql = `${ident(col)} IN (${items.join(",")})`;
      break;
    }
    default:
      throw new Error(`unsupported filter: ${expr}`);
  }
  return negated ? `NOT (${sql})` : sql;
}

function logical(kind, inner) {
  const parts = splitTop(inner).map((p) => {
    const nested = /^(and|or)\((.*)\)$/.exec(p);
    if (nested) return `(${logical(nested[1], nested[2])})`;
    const dot = p.indexOf(".");
    return condition(p.slice(0, dot), p.slice(dot + 1));
  });
  return parts.join(kind === "and" ? " AND " : " OR ");
}

const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

function whereClause(params) {
  const clauses = [];
  for (const [key, value] of params) {
    if (RESERVED.has(key)) continue;
    if (key === "or" || key === "and") {
      clauses.push(`(${logical(key, value.replace(/^\(|\)$/g, ""))})`);
    } else {
      clauses.push(condition(key, value));
    }
  }
  return clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
}

function orderClause(params) {
  const order = params.get("order");
  if (!order) return "";
  const terms = order.split(",").map((t) => {
    const [col, dir] = t.split(".");
    return `${ident(col)} ${dir === "desc" ? "DESC" : "ASC"}`;
  });
  return `ORDER BY ${terms.join(", ")}`;
}

function project(row, select) {
  if (!select || select === "*") return row;
  const out = {};
  for (const c of select.split(",")) out[c.trim()] = row[c.trim()];
  return out;
}

async function restHandler(db, req, res, url, body) {
  const table = url.pathname.replace("/rest/v1/", "");
  ident(table);
  const params = url.searchParams;
  const prefer = req.headers.prefer ?? "";
  const wantsCount = prefer.includes("count=exact");
  const representation = prefer.includes("return=representation");
  const wantsObject = (req.headers.accept ?? "").includes("vnd.pgrst.object");
  const where = whereClause(params);
  let rows = [];
  let total = 0;

  if (req.method === "GET") {
    const limit = params.get("limit");
    const offset = params.get("offset");
    const r = await db.query(
      `SELECT to_jsonb(t) AS j FROM ${ident(table)} t ${where} ${orderClause(params)}
       ${limit ? `LIMIT ${Number(limit)}` : ""} ${offset ? `OFFSET ${Number(offset)}` : ""}`,
    );
    rows = r.rows.map((x) => project(x.j, params.get("select")));
    total = rows.length;
  } else if (req.method === "POST") {
    const records = Array.isArray(body) ? body : [body];
    const conflict = params.get("on_conflict");
    const upsert = prefer.includes("resolution=merge-duplicates");
    const ignore = prefer.includes("resolution=ignore-duplicates");
    for (const rec of records) {
      const cols = Object.keys(rec).map(ident);
      let target = conflict;
      if ((upsert || ignore) && !target) {
        const pk = await db.query(
          `SELECT a.attname FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
           WHERE i.indrelid = ${quote(table)}::regclass AND i.indisprimary`,
        );
        target = pk.rows.map((p) => p.attname).join(",");
      }
      const targetCols = target ? target.split(",").map(ident) : [];
      const onConflict = upsert
        ? `ON CONFLICT (${targetCols.join(",")}) DO UPDATE SET ${cols
            .filter((c) => !targetCols.includes(c))
            .map((c) => `${c} = EXCLUDED.${c}`)
            .join(",")}`
        : ignore
          ? `ON CONFLICT (${targetCols.join(",")}) DO NOTHING`
          : "";
      const r = await db.query(
        `INSERT INTO ${ident(table)} (${cols.join(",")})
         SELECT ${cols.join(",")} FROM json_populate_record(null::${ident(table)}, $1::json)
         ${onConflict} RETURNING to_jsonb(${ident(table)}) AS j`,
        [JSON.stringify(rec)],
      );
      rows.push(...r.rows.map((x) => x.j));
    }
    total = rows.length;
  } else if (req.method === "PATCH") {
    const cols = Object.keys(body).map(ident);
    const r = await db.query(
      `UPDATE ${ident(table)} t SET (${cols.join(",")}) = (
         SELECT ${cols.join(",")}
         FROM json_populate_record(null::${ident(table)}, $1::json)
       ) ${where} RETURNING to_jsonb(t) AS j`,
      [JSON.stringify(body)],
    );
    rows = r.rows.map((x) => x.j);
    total = rows.length;
  } else if (req.method === "DELETE") {
    const r = await db.query(
      `DELETE FROM ${ident(table)} t ${where} RETURNING to_jsonb(t) AS j`,
    );
    rows = r.rows.map((x) => x.j);
    total = rows.length;
  } else {
    throw new Error(`unsupported method ${req.method}`);
  }

  const headers = { "content-type": "application/json" };
  if (wantsCount) headers["content-range"] = `0-${Math.max(total - 1, 0)}/${total}`;
  if (req.method !== "GET" && !representation) {
    res.writeHead(req.method === "POST" ? 201 : 204, headers);
    res.end();
    return;
  }
  if (wantsObject) {
    if (rows.length !== 1) {
      res.writeHead(406, headers);
      res.end(JSON.stringify({ code: "PGRST116", message: "not exactly one row", details: null, hint: null }));
      return;
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify(rows[0]));
    return;
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify(rows));
}

export async function startFakeSupabase() {
  const db = new PGlite({ extensions: { uuid_ossp } });
  await db.exec(AUTH_STUB);
  for (const file of readdirSync(MIGRATIONS).sort()) {
    try {
      await db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
    } catch (e) {
      throw new Error(`Migration ${file} failed: ${e.message}`);
    }
  }
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'test@example.invalid')`, [TEST_USER_ID]);

  const uploads = new Map();
  const http = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, "http://localhost");
      try {
        if (url.pathname.startsWith("/auth/v1/token")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "test-token",
              token_type: "bearer",
              expires_in: 3600,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              refresh_token: "test-refresh",
              user: { id: TEST_USER_ID, aud: "authenticated", email: "test@example.invalid", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
            }),
          );
          return;
        }
        if (url.pathname === "/auth/v1/user") {
          // Only the token this fake hands out is valid; anything else is a 401, like real Auth.
          if (req.headers.authorization !== "Bearer test-token") {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: 401, error_code: "bad_jwt", msg: "invalid JWT" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ id: TEST_USER_ID, aud: "authenticated", email: "test@example.invalid", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() }),
          );
          return;
        }
        if (url.pathname.startsWith("/storage/v1/object/")) {
          const key = url.pathname.replace("/storage/v1/object/", "");
          if (req.method === "DELETE") {
            const { prefixes } = JSON.parse(raw.toString() || "{}");
            const bucket = key.replace(/\/$/, "");
            const removed = [];
            for (const p of prefixes ?? []) {
              if (uploads.delete(`${bucket}/${p}`)) removed.push({ name: p });
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(removed));
            return;
          }
          uploads.set(key, raw);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ Id: key, Key: key }));
          return;
        }
        if (url.pathname.startsWith("/rest/v1/")) {
          const body = raw.length ? JSON.parse(raw.toString()) : undefined;
          await restHandler(db, req, res, url, body);
          return;
        }
        res.writeHead(404);
        res.end("{}");
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: e.code ?? "TEST", message: e.message, details: null, hint: null }));
      }
    });
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${http.address().port}`;
  return {
    url,
    db,
    uploads,
    stop: async () => {
      http.close();
      await db.close();
    },
  };
}
