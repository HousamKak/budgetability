# Budgetability status
Last update: 2026-12-11 by the project-kit session

## Where we stand
- Personal finance web app (React 19, Vite 7, TypeScript, Tailwind 4, paper notebook look) on Supabase (auth,
  Postgres, RLS), live at https://www.budgetability.app (GitHub Pages, deployed from `main`).
- Features live: calendar budget and weekly planner, wallet accounts with USD/AED/LBP balances and per-transaction
  rates, savings goals, analytics, spreadsheet, Forecast page (manual, linked and rule flows, opening balance in
  `user_settings`), Financial Planner Calc tab.
- Last app commit 2026-11-01 (transfers within an account calculate automatically). `develop`, `main` and both
  remotes point at the same commit (8b62bd9).
- The `budgetability-live` MCP server (`mcp-supabase/`) is served to sessions through H's hub. Its v0.2.0 rewrite
  (70 tools, native currency, PGlite end to end tests) is in the working tree but NOT committed: `src/index.ts`,
  `README.md`, `package.json`, `package-lock.json` modified, `src/currency.ts` and `test/` untracked (since 2026-11-01).
- Mobile app is a separate private repo (`budgetability-mobile/`, HousamKak/budgetability-mobile, Expo, EAS); it
  shares this Supabase backend and a ported data layer.
- `npm run lint` has about 60 pre-existing errors on develop (CI tolerates them); the build (tsc + vite) is the gate.

## Running now
- Nothing local. Production: GitHub Pages site and the Supabase project. The MCP server runs only when H spawns it.

## Next
1. Commit the MCP v0.2.0 work in `mcp-supabase/` (run `npm test` there first), or tell Housam why not.
2. Roadmap (`docs/FEATURE-ROADMAP.md`), in his order: recurring items plus a Subscriptions view (data layer first,
   both apps), month rollover ritual, CSV export, phone capture shortcuts, search and payment history, CSV import,
   receipt photos, household budgets (design doc and RLS plan before code).
3. Mobile parity for the currency work (wallet balances, rate overrides) in budgetability-mobile.

## Rules that hold
- The repo is PUBLIC: never commit personal financial data. Real data lives in Supabase (RLS) or in git-ignored
  `*.private.json` (for example `forecast-data-backup.private.json`), `Budget.xlsx`, `private/`.
- MCP credentials (SUPABASE_EMAIL, SUPABASE_PASSWORD) live only in H's vault; never write them to disk, memory or a
  commit. Do not decrypt the vault by hand; ask Housam for the login for a one-off stdio run with `H_REGISTER=0`.
- Planning (budgets, expenses, plans, allocations, savings, forecast, calendar) is always in the base currency; the
  main page and calendar show dollars by default (2026-08-11). New expenses are entered in the paying account's
  currency, edits in base. `docs/currency-spec.md` v2 is the source of truth.
- Legacy `accounts.current_balance` and `initial_balance` are frozen: real balances are in `account_balances`.
- Money and rate inputs are `type="text" inputMode="decimal"` parsed by `parseDecimal` (accepts "." and ","); never
  `type="number"` (it blocked decimals on his phone).
- Forecast links are opt-in, derived (never copied), read-only on the forecast page; linked flows are sky blue,
  manual amber, ghost violet, rules teal. The old cashflow tool's amounts were in thousands.
- Data layer bugs found in one app usually exist in the other (web and mobile share the port); fix both.
- Supabase schema changes go through `supabase/migrations/`; the migration workflow pushes them to production on
  `main` and commits regenerated types (`src/types/database.types.ts`) back to `main`.

## How to run
See dev.json. `npm ci`; the local `.env` points at a local Supabase (`http://127.0.0.1:54321`), which needs Docker
and the Supabase CLI (not installed on this machine on 2026-12-11; `npm run supabase:start` calls `supabase start`).

## How to ship
1. Work on `develop`. `npm run build` must pass (tsc + vite). For `mcp-supabase/` changes: `cd mcp-supabase && npm test`.
2. Commit only your own paths (conventional messages: `feat(area): ...`, `fix(area): ...`).
3. HIS GO: `git push origin develop` (CI builds on develop and main).
4. HIS GO: bring `main` to `develop` (`git checkout main && git merge --ff-only develop`, or `git merge develop` when
   main has the bot's types commit) and `git push origin main`. This deploys www.budgetability.app through
   `github-pages.yml`; check the Pages run and open the site.
5. HIS GO, extra care: if the push to `main` touches `supabase/migrations/`, `database-migration.yml` runs
   `supabase db push --linked` against PRODUCTION and commits the regenerated types to `main`. Afterwards
   `git pull` on main and merge main back into develop.
6. MCP server changes take effect only after `npm run build` in `mcp-supabase/` (dist is git-ignored) and H respawns
   the server.
7. Mobile ships from its own repo (`eas update --branch preview` for JS, `eas build` for native changes).
