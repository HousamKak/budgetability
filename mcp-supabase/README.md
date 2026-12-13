# Budgetability MCP Server — Live (Supabase)

An MCP server (stdio) that operates on the **production Budgetability
backend** — the same Supabase project the web app (budgetability.app) and
the Android app use. Changes made through these tools appear in the apps
immediately, and vice versa.

It signs in as **your real user** with email + password; every query runs
under Supabase Row-Level Security, exactly like the apps. The Supabase URL
and publishable key are public client values (already shipped in both app
bundles) and are baked in as defaults.

> There is a second, separate MCP server at `backend/mcp` that targets the
> standalone (not wired) backend in `backend/api`. The two expose the same
> tool names, so workflows are portable between them.

## Setup

```bash
cd mcp-supabase
npm install && npm run build
```

Register with an MCP client (e.g. Claude Code):

```bash
claude mcp add budgetability-live \
  -e SUPABASE_EMAIL=you@example.com \
  -e SUPABASE_PASSWORD=your-password \
  -- node <absolute path>/mcp-supabase/dist/index.js
```

Optional env: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (defaults point at
the production project).

## How writes behave

The server performs the same operations as the apps' `data-service.ts`:
balance effects flow through `account_transactions` rows, and the database
triggers maintain the per-currency `account_balances` and savings progress.
Allocation rows are written before their balance transaction, the same ordering
fix the apps received.

Money rules:

- **Every movement names its currency.** The balance trigger reads a null
  currency as USD, so the server refuses to write one. `currency` defaults to
  the account's primary and must be one the account holds.
- **Planning figures are in the base currency.** `expenses.amount`, plans,
  budgets, allocations, savings and the forecast are base. What was really paid
  is snapshotted in `original_amount`, `original_currency` and `exchange_rate`.
- **Refunds return exactly what was taken**, in the currency it left, whatever
  the rates are now.
- **Unfunded payments are refused**, as in the app's dialogs: expenses, plan
  payments, transfers, allocations and contributions. The error says what else
  the wallet holds. `allowNegative: true` overdraws on purpose.
- **Future-month expenses are refused**: create a plan instead.

Differences from the app, on purpose:

- `update_expense` leaves the ledger alone unless the paid amount, currency or
  account changes. The app replays a refund and deduction on every edit.
- `update_expense` takes `amount` in the currency the expense was paid in, since
  no dialog is pre-filling a matching pair. Pass `currency` to change it.
- Moving an expense's or plan's date to another month moves its `month_key` too.
- `clear_month` and `delete_account` are dry runs unless `apply: true`.

## Tools

| Area | Tools |
|---|---|
| Months | `get_month_summary`, `set_budget`, `list_budgets`, `clear_month`, `get_account_month_snapshot` |
| Expenses | `list_expenses`, `add_expense`, `update_expense`, `delete_expense`, `search_expenses` |
| Plans | `list_plans`, `add_plan`, `update_plan`, `mark_plan_paid`, `delete_plan` |
| Drafts | `list_drafts`, `add_draft`, `update_draft`, `delete_draft`, `clear_all_drafts` |
| Categories | `list_categories`, `create_category`, `update_category`, `delete_category`, `reorder_categories`, `seed_default_categories`, `normalize_expense_categories` |
| Accounts | `list_accounts`, `create_account`, `update_account`, `set_default_account`, `delete_account` |
| Account groups | `list_account_groups`, `create_account_group`, `update_account_group`, `delete_account_group`, `set_account_groups` |
| Money movement | `deposit`, `transfer`, `list_transactions`, `undo_transaction` |
| Allocations | `list_budget_allocations`, `allocate_to_budget`, `update_budget_allocation`, `remove_budget_allocation` |
| Savings | `list_savings_goals`, `create_savings_goal`, `update_savings_goal`, `delete_savings_goal`, `contribute_to_goal`, `list_savings_contributions`, `upload_savings_goal_image`, `delete_savings_goal_image` |
| Currency | `get_currency_settings`, `set_exchange_rate`, `set_base_currency` |
| Spreadsheet | `list_spreadsheet_entries`, `set_spreadsheet_entry`, `remove_spreadsheet_entry` |
| Forecast | `list_forecast_flows`, `add_forecast_flow`, `add_forecast_flows`, `update_forecast_flow`, `delete_forecast_flow`, `set_forecast_link`, `list_pickable_expenses`, `set_flow_members`, `evaluate_forecast_rules`, `get_forecast_opening_balance`, `set_forecast_opening_balance` |

Months are `"YYYY-MM"`. **These tools write to your real data**: there is no
sandbox on the live server.

Not exposed, because the apps don't use them either: `profiles` and `audit_logs`.

## Tests

```bash
npm test
```

Builds the server and drives it end to end over stdio against a throwaway
database: PGlite running the repo's real migrations, triggers and constraints,
behind a small local stand-in for the Supabase HTTP APIs. It never contacts
production. The suite fails if any tool goes unexercised. Row-level security and
real storage are not covered, because the stand-in connects as a superuser and
fakes the storage API.

## Registry self-registration

When `MCP_REGISTRY_URL` is set, the server announces itself on startup
(identity, stdio transport, env requirements, and every tool with its JSON
Schema) via `POST {url}/register`, heartbeats every
`MCP_REGISTRY_HEARTBEAT_SECONDS` (default 300, `0` off), and posts
`{url}/unregister` on shutdown. Optional `MCP_REGISTRY_TOKEN` is sent as a
bearer token. Unset = disabled; a failing registry never affects the
server. Full contract: [docs/MCP-REGISTRY.md](../docs/MCP-REGISTRY.md).

## Registering with the H orchestrator (self-announce, like comms-hub)

Budgetability stays an external, standalone MCP server — it does **not** live
inside H. It registers itself the **same way comms-hub does**: on startup (and on
a TTL timer) it POSTs its **launch spec** to H's registry at
`POST {H}/api/mcp-servers/announce` (auth: `x-api-key`) with a 1-hour TTL. H then
merges every *live* registry server into the MCP config of every terminal/agent
it spawns — and **spawns this server itself** (`node dist/index.js`) per consumer.
Each spawned instance re-announces on startup, so the entry stays `up`
resiliently (many short-lived registrars on a long TTL), instead of dying with a
single standalone heartbeat process.

So you no longer launch through a hook — just run the server directly, exactly
like comms-hub's `node dist/mcp.js`:

```bash
SUPABASE_EMAIL=you@example.com SUPABASE_PASSWORD=your-password \
  node dist/index.js          # serves stdio AND self-registers with H
```

Run it once (leave the terminal open, or let it re-announce every 30 min to keep
itself `up`); once it's `up`, H respawns it into every agent/terminal on demand.
The first launch's `SUPABASE_*` creds travel **inside the launch spec's env**, so
every H-spawned instance can sign in and re-announce without re-supplying them.

Config (all optional, env overrides): `H_API_BASE` (default
`http://127.0.0.1:3100`), `H_API_KEY` / `H_MCP_KEY_FILE` (default reads
`D:\dev\H\data\mcp-api-key`), `H_REGISTER=0` to disable. Against the desktop app
set `H_API_BASE=http://127.0.0.1:4100`. Registration is best-effort — if H is
unreachable the MCP server still runs normally, only discovery is lost.

> The old `scripts/h-announce.mjs` hook (single process, short TTL) is now
> obsolete — the server self-announces. Wiring it into a Claude client still
> works the same, just point at `dist/index.js`:
>
> ```bash
> claude mcp add budgetability-live \
>   -e SUPABASE_EMAIL=you@example.com -e SUPABASE_PASSWORD=your-password \
>   -- node <absolute path>/mcp-supabase/dist/index.js
> ```
