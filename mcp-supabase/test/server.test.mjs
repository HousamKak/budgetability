// End-to-end tests: the built server over real stdio, supabase-js over real HTTP,
// against a throwaway database running the repo's real migrations and triggers.
// Nothing here can reach production: the server is pointed at a local URL, and
// the suite refuses to run otherwise.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeSupabase, TEST_USER_ID } from "./fake-supabase.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "dist", "index.js");

let backend;
let client;
const called = new Set();

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const THIS_MONTH = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
const TODAY = `${THIS_MONTH}-01`;
const nextMonthDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
const NEXT_MONTH = `${nextMonthDate.getFullYear()}-${pad(nextMonthDate.getMonth() + 1)}`;
const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
const PREV_MONTH = `${prevMonthDate.getFullYear()}-${pad(prevMonthDate.getMonth() + 1)}`;
const YEAR = now.getFullYear();

async function raw(name, args = {}) {
  called.add(name);
  return client.callTool({ name, arguments: args });
}

async function call(name, args = {}) {
  const res = await raw(name, args);
  const text = res.content?.[0]?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}

async function refused(name, args, pattern) {
  const res = await raw(name, args);
  assert.equal(res.isError, true, `${name} should have been refused`);
  assert.match(res.content[0].text, pattern);
}

async function balances(id) {
  const { accounts } = await call("list_accounts");
  return accounts.find((a) => a.id === id).balances;
}

async function ledger(id) {
  return (await call("list_transactions", { accountId: id, limit: 1000 })).transactions;
}

let n = 0;
const wallet = async (args) =>
  (await call("create_account", { name: `Wallet ${++n}`, accountType: "cash", ...args })).id;

before(async () => {
  backend = await startFakeSupabase();
  assert.match(backend.url, /^http:\/\/127\.0\.0\.1:/, "tests must only ever use a local backend");
  await backend.db.query(
    `INSERT INTO exchange_rates (user_id, currency, rate) VALUES ($1, 'AED', 3.68)`,
    [TEST_USER_ID],
  );
  const { PATH, SystemRoot, TEMP, TMP, USERPROFILE, HOME } = process.env;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    // A clean environment on purpose: no inherited Supabase or registry settings.
    env: Object.fromEntries(
      Object.entries({
        PATH,
        SystemRoot,
        TEMP,
        TMP,
        USERPROFILE,
        HOME,
        SUPABASE_URL: backend.url,
        SUPABASE_PUBLISHABLE_KEY: "test-key",
        SUPABASE_EMAIL: "test@example.invalid",
        SUPABASE_PASSWORD: "test-password",
        H_REGISTER: "0",
      }).filter(([, v]) => v !== undefined),
    ),
    stderr: "ignore",
  });
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
  await backend?.stop();
});

test("accounts: opening balances survive, per currency", async () => {
  const id = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 1000, AED: 500 } });
  assert.deepEqual(await balances(id), { USD: 1000, AED: 500 });
  await call("deposit", { accountId: id, amount: 200, currency: "USD" });
  // The old server wrote no balance rows, so this used to show 200.
  assert.deepEqual(await balances(id), { USD: 1200, AED: 500 });

  const { accounts } = await call("list_accounts");
  const a = accounts.find((x) => x.id === id);
  assert.equal(a.baseBalance, 1200 + 135.87);
  assert.deepEqual(a.initialBalances, { USD: 1000, AED: 500 });

  const short = await wallet({ initialBalance: 75 });
  assert.deepEqual(await balances(short), { USD: 75 });
});

test("deposit: defaults to the wallet's primary, snapshots base, checks currency", async () => {
  const id = await wallet({ currency: "AED", initialBalance: 0 });
  const res = await call("deposit", { accountId: id, amount: 368, note: "salary", inForecast: true });
  assert.equal(res.currency, "AED");
  assert.equal(res.baseAmount, 100);
  // The old server added USD 368 here.
  assert.deepEqual(await balances(id), { AED: 368 });
  const [tx] = await ledger(id);
  assert.equal(tx.baseAmount, 100);
  assert.equal(tx.inForecast, true);
  await refused("deposit", { accountId: id, amount: 1, currency: "LBP" }, /does not hold LBP/);
  await call("undo_transaction", { transactionId: tx.id });
  assert.deepEqual(await balances(id), { AED: 0 });
});

test("transfer: converts across currencies, in-wallet exchange, funds guard", async () => {
  const usd = await wallet({ initialBalance: 500 });
  const aed = await wallet({ currency: "AED", initialBalance: 0 });
  // No currencies named: the old server moved USD 100 into a USD row here.
  const moved = await call("transfer", { fromAccountId: usd, toAccountId: aed, amount: 100 });
  assert.deepEqual(moved.received, { amount: 368, currency: "AED" });
  assert.deepEqual(await balances(usd), { USD: 400 });
  assert.deepEqual(await balances(aed), { AED: 368 });

  // Explicit received amount sets the recorded rate.
  const both = await wallet({
    currencies: ["USD", "AED", "LBP"],
    initialBalances: { USD: 0, AED: 1104 },
  });
  const ex = await call("transfer", {
    fromAccountId: both,
    toAccountId: both,
    amount: 1104,
    currency: "AED",
    toCurrency: "USD",
    toAmount: 300,
  });
  assert.equal(ex.exchangeRate, 0.27173913);
  assert.equal((await balances(both)).AED, 0);
  assert.equal((await balances(both)).USD, 300);
  const [row] = await ledger(both);
  assert.equal(row.baseAmount, 300);

  await refused(
    "transfer",
    { fromAccountId: both, toAccountId: both, amount: 1, currency: "USD" },
    /must change currency/,
  );
  await refused(
    "transfer",
    { fromAccountId: usd, toAccountId: aed, amount: 9999 },
    /not enough/,
  );
  assert.deepEqual(await balances(usd), { USD: 400 }, "a refused transfer writes nothing");
  // Same-currency plain move to a wallet that holds the source currency.
  const other = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 0 } });
  const plain = await call("transfer", { fromAccountId: usd, toAccountId: other, amount: 10 });
  assert.deepEqual(plain.received, { amount: 10, currency: "USD" });
  assert.equal(plain.exchangeRate, undefined);
  // Exchange rate given instead of a received amount.
  const byRate = await call("transfer", {
    fromAccountId: usd,
    toAccountId: aed,
    amount: 10,
    exchangeRate: 3.7,
  });
  assert.deepEqual(byRate.received, { amount: 37, currency: "AED" });
});

test("expenses: pay in the wallet's currency, budget sees base", async () => {
  const aed = await wallet({ currency: "AED", initialBalance: 1000 });
  const e = await call("add_expense", {
    date: TODAY,
    amount: 100,
    accountId: aed,
    category: "Bills",
    note: "aed bill",
    inForecast: true,
  });
  assert.equal(e.amount, 27.17);
  assert.deepEqual(e.paid, { amount: 100, currency: "AED" });
  // The old server took USD -100 here and left AED untouched.
  assert.deepEqual(await balances(aed), { AED: 900 });

  const { expenses } = await call("list_expenses", { monthKey: THIS_MONTH });
  const row = expenses.find((x) => x.id === e.id);
  assert.equal(row.originalAmount, 100);
  assert.equal(row.originalCurrency, "AED");
  assert.equal(row.inForecast, true);

  const [tx] = await ledger(aed);
  assert.equal(tx.currency, "AED");
  assert.equal(tx.baseAmount, 27.17);

  // Refund goes back in AED. The old server refunded USD 27.17.
  await call("delete_expense", { expenseId: e.id });
  assert.deepEqual(await balances(aed), { AED: 1000 });
  assert.equal((await ledger(aed))[0].note, "Refund: aed bill");
});

test("expenses: refused when unfunded or in a future month", async () => {
  const empty = await wallet({ initialBalance: 5 });
  const before = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses.length;
  await refused("add_expense", { date: TODAY, amount: 50, accountId: empty }, /not enough/);
  await refused("add_expense", { date: `${NEXT_MONTH}-01`, amount: 1 }, /future month/);
  await refused(
    "add_expense",
    { date: TODAY, amount: 1, accountId: empty, currency: "AED" },
    /does not hold AED/,
  );
  assert.equal((await call("list_expenses", { monthKey: THIS_MONTH })).expenses.length, before);
  assert.deepEqual(await balances(empty), { USD: 5 });

  // Told where the money is.
  const multi = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 0, AED: 200 } });
  await refused("add_expense", { date: TODAY, amount: 10, accountId: multi }, /also holds AED 200/);

  // Overdrawing on purpose is still possible.
  await call("add_expense", { date: TODAY, amount: 50, accountId: empty, allowNegative: true });
  assert.deepEqual(await balances(empty), { USD: -45 });

  // No account: nothing to check, base currency.
  const free = await call("add_expense", { date: TODAY, amount: 3, note: "cash somewhere" });
  assert.deepEqual(free.paid, { amount: 3, currency: "USD" });
});

test("update_expense: native reconciliation, no ledger noise, forecast flags", async () => {
  const aed = await wallet({ currency: "AED", initialBalance: 1000 });
  const other = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 500, AED: 500 } });
  const { id } = await call("add_expense", { date: TODAY, amount: 100, accountId: aed });

  // Note-only edit: the ledger must not change.
  const count = (await ledger(aed)).length;
  const noted = await call("update_expense", { expenseId: id, note: "renamed", inForecast: true });
  assert.equal(noted.balancesAdjusted, false);
  assert.equal((await ledger(aed)).length, count);

  // Amount stays in the currency it was paid in, at the rate it was paid at.
  await call("update_expense", { expenseId: id, amount: 200 });
  assert.deepEqual(await balances(aed), { AED: 800 });
  let row = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses.find((x) => x.id === id);
  assert.equal(row.originalAmount, 200);
  assert.equal(row.amount, 54.35);
  const later = (await ledger(aed)).slice(0, 2).map((t) => t.note).sort();
  assert.deepEqual(later, ["Expense updated - new amount deducted", "Expense updated - old amount refunded"]);

  // Move to another account: full refund, deducted from the new one.
  await call("update_expense", { expenseId: id, accountId: other });
  assert.deepEqual(await balances(aed), { AED: 1000 });
  assert.equal((await balances(other)).AED, 300);

  // Change the currency: same base value, re-denominated.
  await call("update_expense", { expenseId: id, currency: "USD" });
  const after = await balances(other);
  assert.equal(after.AED, 500);
  assert.equal(after.USD, 500 - 54.35);
  row = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses.find((x) => x.id === id);
  assert.equal(row.originalCurrency, undefined, "a base payment clears the native snapshot");
  assert.equal(row.exchangeRate, undefined);

  // Top-up guard counts what the edit gives back.
  await refused("update_expense", { expenseId: id, amount: 99999 }, /not enough/);
  await call("update_expense", { expenseId: id, amount: 54.35, allowNegative: false });

  // Detach: refunds and leaves the record.
  await call("update_expense", { expenseId: id, accountId: null });
  assert.equal((await balances(other)).USD, 500);

  // Moving the date moves the month.
  await call("update_expense", { expenseId: id, date: `${PREV_MONTH}-15` });
  const prev = (await call("list_expenses", { monthKey: PREV_MONTH })).expenses;
  assert.ok(prev.some((x) => x.id === id));
  await refused("update_expense", { expenseId: id, date: `${NEXT_MONTH}-02` }, /future month/);
  await refused("update_expense", { expenseId: id }, /Nothing to update/);
  await refused("update_expense", { expenseId: id, monthKey: NEXT_MONTH, note: "x" }, /not found/);

  // forecastEnabled round trip, unrelated to money.
  await call("update_expense", { expenseId: id, forecastEnabled: false });
  const muted = (await call("list_expenses", { monthKey: PREV_MONTH })).expenses.find((x) => x.id === id);
  assert.equal(muted.forecastEnabled, false);
});

test("plans: week follows the date, edits have no money effect", async () => {
  const p = await call("add_plan", { amount: 40, targetDate: `${NEXT_MONTH}-20`, note: "later" });
  assert.equal(p.monthKey, NEXT_MONTH);
  const list = (await call("list_plans", { monthKey: NEXT_MONTH })).plans;
  const row = list.find((x) => x.id === p.id);
  const [y, m] = NEXT_MONTH.split("-").map(Number);
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  assert.equal(row.weekIndex, Math.floor((offset + 19) / 7));

  await call("update_plan", { planId: p.id, amount: 45, inForecast: true, targetDate: `${THIS_MONTH}-05` });
  const moved = (await call("list_plans", { monthKey: THIS_MONTH })).plans.find((x) => x.id === p.id);
  assert.equal(moved.amount, 45);
  assert.equal(moved.inForecast, true);
  await call("delete_plan", { planId: p.id });
  await refused("delete_plan", { planId: p.id }, /not found/);
});

test("mark_plan_paid: carries the forecast flag, pays any balance, records the real amount", async () => {
  const w = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 300, AED: 1000 } });
  const flagged = await call("add_plan", {
    amount: 100,
    targetDate: TODAY,
    accountId: w,
    note: "flagged",
    inForecast: true,
    forecastEnabled: false,
  });
  const paid = await call("mark_plan_paid", { planId: flagged.id, paidAmount: 90 });
  assert.equal(paid.amount, 90, "the plan's figure is only an estimate");
  assert.equal((await balances(w)).USD, 210);
  const exp = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses.find((x) => x.id === paid.expenseId);
  // The old server dropped these, so paid bills vanished from the forecast.
  assert.equal(exp.inForecast, true);
  assert.equal(exp.forecastEnabled, false);
  const plans = (await call("list_plans", { monthKey: THIS_MONTH })).plans;
  assert.ok(!plans.some((x) => x.id === flagged.id));

  // Pay a USD plan out of AED: converts, without a separate exchange.
  const fromAed = await call("add_plan", { amount: 100, targetDate: TODAY, accountId: w });
  const res = await call("mark_plan_paid", { planId: fromAed.id, currency: "AED" });
  assert.deepEqual(res.paid, { amount: 368, currency: "AED" });
  assert.equal(res.amount, 100);
  assert.equal((await balances(w)).AED, 632);

  // Unfunded: refused, and the plan is still there.
  const big = await call("add_plan", { amount: 5000, targetDate: TODAY, accountId: w });
  await refused("mark_plan_paid", { planId: big.id }, /not enough/);
  assert.ok((await call("list_plans", { monthKey: THIS_MONTH })).plans.some((x) => x.id === big.id));
  await call("delete_plan", { planId: big.id });

  const future = await call("add_plan", { amount: 1, targetDate: `${NEXT_MONTH}-01` });
  await refused("mark_plan_paid", { planId: future.id }, /future-month/);
  await call("delete_plan", { planId: future.id });
});

test("allocations: refunds return exactly what was taken, per currency", async () => {
  const w = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 1000, AED: 3680 } });
  const a = await call("allocate_to_budget", { monthKey: THIS_MONTH, accountId: w, amount: 368, currency: "AED" });
  assert.equal(a.allocated, 100);
  assert.equal((await balances(w)).AED, 3312);
  await call("allocate_to_budget", { monthKey: THIS_MONTH, accountId: w, amount: 100, currency: "USD" });
  let rows = (await call("list_budget_allocations", { accountId: w })).allocations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 200);

  // Half back: half of each currency, whatever the rate is by then.
  await call("set_exchange_rate", { currency: "AED", rate: 4 });
  await call("update_budget_allocation", { monthKey: THIS_MONTH, accountId: w, amount: 100 });
  let b = await balances(w);
  assert.equal(b.USD, 950);
  assert.equal(b.AED, 3496);
  await call("set_exchange_rate", { currency: "AED", rate: 3.68 });

  // Increase at the Settings rate.
  await call("update_budget_allocation", { monthKey: THIS_MONTH, accountId: w, amount: 110, currency: "USD" });
  assert.equal((await balances(w)).USD, 940);

  await refused(
    "update_budget_allocation",
    { monthKey: THIS_MONTH, accountId: w, amount: 999999 },
    /not enough/,
  );
  await refused(
    "allocate_to_budget",
    { monthKey: THIS_MONTH, accountId: w, amount: 999999 },
    /not enough/,
  );
  await refused(
    "update_budget_allocation",
    { monthKey: PREV_MONTH, accountId: w, amount: 1 },
    /No allocation/,
  );

  await call("remove_budget_allocation", { monthKey: THIS_MONTH, accountId: w });
  b = await balances(w);
  assert.equal(b.USD, 1000);
  assert.equal(b.AED, 3680);
  rows = (await call("list_budget_allocations", { monthKey: THIS_MONTH, accountId: w })).allocations;
  assert.equal(rows.length, 0);
  await refused("remove_budget_allocation", { monthKey: THIS_MONTH, accountId: w }, /No allocation/);
});

test("savings: contributions pay native, advance the goal in base", async () => {
  const w = await wallet({ currency: "AED", initialBalance: 1000 });
  const { id } = await call("create_savings_goal", { name: "Trip", targetAmount: 150, color: "#123456" });
  const c = await call("contribute_to_goal", { goalId: id, accountId: w, amount: 368, note: "first" });
  assert.equal(c.contributed, 100);
  assert.deepEqual(await balances(w), { AED: 632 });
  let goal = (await call("list_savings_goals")).goals.find((g) => g.id === id);
  assert.equal(goal.currentAmount, 100);
  assert.equal(goal.color, "#123456");
  assert.equal(goal.isCompleted, false);

  await refused("contribute_to_goal", { goalId: id, accountId: w, amount: 9999 }, /not enough/);
  await call("contribute_to_goal", { goalId: id, accountId: w, amount: 200, exchangeRate: 0.25 });
  goal = (await call("list_savings_goals")).goals.find((g) => g.id === id);
  assert.equal(goal.currentAmount, 150);
  assert.equal(goal.isCompleted, true);

  const { contributions } = await call("list_savings_contributions", { goalId: id });
  assert.equal(contributions.length, 2);

  await call("update_savings_goal", { goalId: id, name: "Big trip", targetAmount: 900, deadline: `${YEAR}-12-31` });
  goal = (await call("list_savings_goals")).goals.find((g) => g.id === id);
  assert.equal(goal.name, "Big trip");
  assert.equal(goal.deadline, `${YEAR}-12-31`);

  const dir = mkdtempSync(join(tmpdir(), "mcp-image-"));
  try {
    const file = join(dir, "goal.png");
    writeFileSync(file, Buffer.from([1, 2, 3]));
    const { imageUrl } = await call("upload_savings_goal_image", { filePath: file });
    assert.match(imageUrl, /savings-goal-images\/.+\.png$/);
    assert.equal(backend.uploads.size, 1);
    await call("update_savings_goal", { goalId: id, imageUrl });
    await call("delete_savings_goal_image", { imageUrl });
    assert.equal(backend.uploads.size, 0);
    const bad = join(dir, "secret.txt");
    writeFileSync(bad, "x");
    await refused("upload_savings_goal_image", { filePath: bad }, /Unsupported image type/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  await call("delete_savings_goal", { goalId: id });
  assert.ok(!(await call("list_savings_goals")).goals.some((g) => g.id === id));
  assert.deepEqual(await balances(w), { AED: 432 }, "contributed money stays out, as in the app");
});

test("currency settings: rates per USD, base other than USD values correctly", async () => {
  const s = await call("get_currency_settings");
  assert.equal(s.baseCurrency, "USD");
  const lbp = s.rates.find((r) => r.currency === "LBP");
  assert.equal(lbp.ratePerUsd, 89500);
  assert.equal(lbp.isAppDefault, true);
  assert.equal(s.rates.find((r) => r.currency === "AED").ratePerUsd, 3.68);

  const w = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 100, AED: 100 } });
  await call("set_base_currency", { currency: "AED" });
  try {
    const { baseCurrency, accounts } = await call("list_accounts");
    assert.equal(baseCurrency, "AED");
    // The old server counted USD as 0 and divided AED by 3.68 here.
    assert.equal(accounts.find((a) => a.id === w).baseBalance, 468);
  } finally {
    await call("set_base_currency", { currency: "USD" });
  }
});

test("accounts: edit, default, groups, delete", async () => {
  const w = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 10 } });
  await call("update_account", { accountId: w, name: "Renamed", accountType: "savings", color: "#111111" });
  await refused("update_account", { accountId: w, currencies: ["AED"], currency: "AED" }, /still has USD 10/);
  await refused("update_account", { accountId: w, currency: "LBP" }, /must be one of/);
  await refused("update_account", { accountId: w }, /Nothing to update/);

  await call("set_default_account", { accountId: w });
  const second = await wallet({ initialBalance: 0 });
  await call("set_default_account", { accountId: second });
  const { accounts } = await call("list_accounts");
  assert.equal(accounts.find((a) => a.id === w).isDefault, false, "only one default");
  assert.equal(accounts.find((a) => a.id === second).isDefault, true);

  const g1 = (await call("create_account_group", { name: "Bank" })).id;
  const g2 = (await call("create_account_group", { name: "Cash", color: "#222222" })).id;
  await call("update_account_group", { groupId: g2, name: "Cash box" });
  await call("set_account_groups", { accountId: w, groupIds: [g1, g2] });
  let groups = (await call("list_account_groups")).groups;
  assert.deepEqual(groups.find((g) => g.id === g1).accountIds, [w]);
  assert.equal(groups.find((g) => g.id === g2).name, "Cash box");
  assert.deepEqual(
    (await call("list_accounts")).accounts.find((a) => a.id === w).groupIds.sort(),
    [g1, g2].sort(),
  );
  await call("set_account_groups", { accountId: w, groupIds: [g2] });
  await call("delete_account_group", { groupId: g2 });
  groups = (await call("list_account_groups")).groups;
  assert.deepEqual(groups.find((g) => g.id === g1).accountIds, []);
  assert.ok((await call("list_accounts")).accounts.some((a) => a.id === w), "the account survives");

  // Deleting refunds allocations first, and is a dry run unless applied.
  await call("allocate_to_budget", { monthKey: THIS_MONTH, accountId: w, amount: 4 });
  const preview = await call("delete_account", { accountId: w });
  assert.equal(preview.applied, false);
  assert.equal(preview.allocationsToRefund.length, 1);
  assert.ok((await call("list_accounts")).accounts.some((a) => a.id === w));
  const done = await call("delete_account", { accountId: w, apply: true });
  assert.equal(done.applied, true);
  assert.ok(!(await call("list_accounts")).accounts.some((a) => a.id === w));
  const left = (await call("list_budget_allocations", { accountId: w })).allocations;
  assert.equal(left.length, 0);
});

test("categories: create last, reorder, seed, delete detaches expenses", async () => {
  const seeded = await call("seed_default_categories");
  assert.equal(seeded.added.length, 8);
  assert.deepEqual((await call("seed_default_categories")).added, []);

  const made = await call("create_category", { name: "Temp", color: "#000000", icon: "x" });
  assert.equal(made.sortOrder, 8);
  await call("update_category", { categoryId: made.id, color: "#ffffff" });
  const { categories } = await call("list_categories");
  const ids = categories.map((c) => c.id);
  await call("reorder_categories", { orderedIds: [made.id, ...ids.filter((i) => i !== made.id)] });
  assert.equal((await call("list_categories")).categories[0].id, made.id);

  const byId = await call("add_expense", { date: TODAY, amount: 1, category: "Temp", categoryId: made.id });
  const byText = await call("add_expense", { date: TODAY, amount: 1, category: "Temp" });
  await call("delete_category", { categoryId: made.id });
  const rows = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses;
  for (const id of [byId.id, byText.id]) {
    const row = rows.find((x) => x.id === id);
    assert.ok(row, "the expense is kept");
    assert.equal(row.categoryId, undefined);
  }
  assert.equal(rows.find((x) => x.id === byText.id).category, undefined);
  await refused("delete_category", { categoryId: made.id }, /not found/);

  // Free-text cleanup still works.
  const messy = await call("add_expense", { date: TODAY, amount: 1, category: "groceries" });
  const dry = await call("normalize_expense_categories", {});
  assert.equal(dry.applied, false);
  assert.ok(dry.changes.some((c) => c.category === "Groceries"));
  await call("normalize_expense_categories", { apply: true });
  const fixed = (await call("list_expenses", { monthKey: THIS_MONTH })).expenses.find((x) => x.id === messy.id);
  assert.equal(fixed.category, "Groceries");
  assert.ok(fixed.categoryId);
});

test("drafts and spreadsheet entries", async () => {
  const { id } = await call("add_draft", { note: "maybe", amount: 12.5, category: "Other", date: TODAY });
  await call("update_draft", { draftId: id, amount: null, note: "maybe not" });
  let { drafts } = await call("list_drafts");
  assert.equal(drafts[0].note, "maybe not");
  assert.equal(drafts[0].amount, undefined);
  await call("delete_draft", { draftId: id });
  await refused("delete_draft", { draftId: id }, /not found/);
  await call("add_draft", { note: "a" });
  await call("add_draft", { note: "b" });
  assert.equal((await call("clear_all_drafts", { confirm: true })).deleted, 2);
  drafts = (await call("list_drafts")).drafts;
  assert.equal(drafts.length, 0);

  await call("set_spreadsheet_entry", { monthKey: THIS_MONTH, columnKey: "car", value: 10 });
  await call("set_spreadsheet_entry", { monthKey: THIS_MONTH, columnKey: "car", value: 20 });
  const { entries } = await call("list_spreadsheet_entries", { monthKey: THIS_MONTH });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].value, 20);
  await call("remove_spreadsheet_entry", { monthKey: THIS_MONTH, columnKey: "car" });
  await refused("remove_spreadsheet_entry", { monthKey: THIS_MONTH, columnKey: "car" }, /not found/);
});

test("forecast: links, groups, rule evaluation, bulk add, clearing a rule", async () => {
  const w = await wallet({ initialBalance: 1000 });
  const paid = await call("add_expense", { date: `${PREV_MONTH}-02`, amount: 100, accountId: w, note: "a" });
  const paid2 = await call("add_expense", { date: `${PREV_MONTH}-03`, amount: 50, accountId: w, note: "b" });
  const count = (await ledger(w)).length;

  await call("set_forecast_link", { kind: "expense", id: paid.id, inForecast: true });
  const y = Number(PREV_MONTH.slice(0, 4));
  let view = await call("list_forecast_flows", { year: y });
  assert.ok(view.linked.some((l) => l.id === paid.id && l.kind === "expense"));
  assert.equal((await ledger(w)).length, count, "the flag never touches the ledger");

  const plan = await call("add_plan", { amount: 9, targetDate: TODAY });
  await call("set_forecast_link", { kind: "plan", id: plan.id, inForecast: true, forecastEnabled: false });
  const planRow = (await call("list_plans", { monthKey: THIS_MONTH })).plans.find((p) => p.id === plan.id);
  assert.equal(planRow.inForecast, true);
  assert.equal(planRow.forecastEnabled, false);
  await call("delete_plan", { planId: plan.id });

  await refused("set_forecast_link", { kind: "expense", id: paid.id }, /Nothing to update/);
  const expenseTx = (await ledger(w)).find((t) => t.transactionType === "expense");
  await refused("set_forecast_link", { kind: "deposit", id: expenseTx.id, inForecast: true }, /deposit not found/);

  // A group's members count once: joining clears the expense's own mark.
  const group = await call("add_forecast_flow", {
    year: y,
    months: [],
    type: "out",
    name: "Trip",
    ruleSource: "picked",
  });
  const typed = await call("add_forecast_flow", { year: y, months: [12], type: "out", name: "typed", value: 5 });
  await refused("set_flow_members", { flowId: typed.id, expenseIds: [paid.id] }, /Only a flow with ruleSource/);
  await call("set_flow_members", { flowId: group.id, expenseIds: [paid.id, paid2.id] });
  const pick = await call("list_pickable_expenses", { fromMonth: PREV_MONTH, toMonth: PREV_MONTH });
  const member = pick.expenses.find((e) => e.id === paid.id);
  assert.equal(member.forecastFlowId, group.id);
  assert.equal(member.inForecast, false);
  let evald = await call("evaluate_forecast_rules", { year: y });
  const line = evald.flows.find((f) => f.id === group.id);
  assert.deepEqual(line.months.map((m) => m.value), [150]);
  await call("set_flow_members", { flowId: group.id, expenseIds: [paid.id] });
  evald = await call("evaluate_forecast_rules", { year: y });
  assert.deepEqual(evald.flows.find((f) => f.id === group.id).months.map((m) => m.value), [100]);

  // Marking individually takes it back out of the group.
  await call("update_expense", { expenseId: paid.id, inForecast: true });
  const back = (await call("list_pickable_expenses", { fromMonth: PREV_MONTH, toMonth: PREV_MONTH })).expenses.find((e) => e.id === paid.id);
  assert.equal(back.forecastFlowId, undefined);

  // A rule with a target: closed months real, current month on target.
  const monthNum = Number(PREV_MONTH.slice(5, 7));
  const thisNum = Number(THIS_MONTH.slice(5, 7));
  const rule = await call("add_forecast_flow", {
    year: y,
    months: y === YEAR ? [monthNum, thisNum] : [monthNum],
    type: "out",
    name: "Monthly",
    ruleSource: "expenses",
    ruleAccountIds: [w],
    ruleTargetValue: 777,
  });
  evald = await call("evaluate_forecast_rules", { year: y });
  const months = evald.flows.find((f) => f.id === rule.id).months;
  assert.equal(months[0].value, 50, "excludes the individually marked expense");
  if (y === YEAR) assert.equal(months[1].value, 777);

  const bulk = await call("add_forecast_flows", {
    flows: [
      { year: YEAR, months: [1], type: "in", name: "x", value: 1 },
      { year: YEAR, months: [2], type: "out", name: "y", uncertain: true, lowValue: 1, highValue: 2 },
    ],
  });
  assert.equal(bulk.created.length, 2);
  view = await call("list_forecast_flows", { year: YEAR });
  const [fx, fy] = bulk.created.map((c) => view.flows.find((f) => f.id === c.id));
  assert.equal(fy.sortOrder, fx.sortOrder + 1);
  assert.equal(fy.uncertain, true);

  await call("update_forecast_flow", {
    flowId: rule.id,
    clearRule: true,
    value: 42,
    name: "Typed now",
    type: "in",
    enabled: false,
    months: [1],
  });
  const cleared = (await call("list_forecast_flows", { year: y })).flows.find((f) => f.id === rule.id);
  assert.equal(cleared.rule, undefined);
  assert.equal(cleared.value, 42);
  assert.equal(cleared.type, "in");
  await refused("update_forecast_flow", { flowId: rule.id }, /Nothing to update/);
  await call("delete_forecast_flow", { flowId: rule.id });
  await refused("delete_forecast_flow", { flowId: rule.id }, /not found/);

  // Deleting a group leaves its members as ordinary expenses.
  await call("delete_forecast_flow", { flowId: group.id });
  assert.ok((await call("list_expenses", { monthKey: PREV_MONTH })).expenses.some((e) => e.id === paid.id));

  await call("set_forecast_opening_balance", { value: 1234.5 });
  assert.equal((await call("get_forecast_opening_balance")).openingBalance, 1234.5);
});

test("months: summary, budgets, snapshot rewind, clear_month", async () => {
  await call("set_budget", { monthKey: PREV_MONTH, amount: 500 });
  await call("set_budget", { monthKey: PREV_MONTH, amount: 700 });
  const { budgets } = await call("list_budgets", { fromMonth: PREV_MONTH, toMonth: PREV_MONTH });
  assert.deepEqual(budgets, [{ monthKey: PREV_MONTH, amount: 700 }]);

  const w = await wallet({ currencies: ["USD", "AED"], initialBalances: { USD: 100, AED: 0 } });
  await call("deposit", { accountId: w, amount: 50, currency: "USD" });
  await call("add_expense", { date: TODAY, amount: 30, accountId: w, category: "Bills" });
  const now = await call("get_account_month_snapshot", { monthKey: THIS_MONTH });
  assert.equal(now.accounts[w].balances.USD, 120);
  assert.equal(now.accounts[w].inflow.USD, 50);
  assert.equal(now.accounts[w].outflow.USD, 30);
  // Rewound: as it stood before this month's activity.
  const then = await call("get_account_month_snapshot", { monthKey: PREV_MONTH });
  assert.equal(then.accounts[w].balances.USD, 100);
  assert.equal(then.accounts[w].outflow.USD, undefined);

  const found = await call("search_expenses", { query: "Bills", fromMonth: THIS_MONTH, toMonth: THIS_MONTH, limit: 1 });
  assert.equal(found.expenses.length, 1);

  const summary = await call("get_month_summary", { monthKey: PREV_MONTH });
  assert.equal(summary.budget, 700);

  // Clear: dry run touches nothing; apply refunds allocations, not expenses.
  const m = "2020-03";
  const cw = await wallet({ currency: "USD", initialBalance: 100 });
  await call("set_budget", { monthKey: m, amount: 10 });
  await call("add_plan", { monthKey: m, amount: 5 });
  await call("add_expense", { date: `${m}-10`, amount: 20, accountId: cw });
  await call("allocate_to_budget", { monthKey: m, accountId: cw, amount: 10 });
  assert.deepEqual(await balances(cw), { USD: 70 });
  const dry = await call("clear_month", { monthKey: m });
  assert.equal(dry.applied, false);
  assert.equal(dry.expenses, 1);
  assert.equal((await call("list_plans", { monthKey: m })).plans.length, 1);
  await call("clear_month", { monthKey: m, apply: true });
  assert.equal((await call("list_plans", { monthKey: m })).plans.length, 0);
  assert.equal((await call("list_expenses", { monthKey: m })).expenses.length, 0);
  assert.equal((await call("get_month_summary", { monthKey: m })).budget, 0);
  assert.deepEqual(await balances(cw), { USD: 80 });
});

test("history past the 1000-row page limit is not dropped", async () => {
  const w = await wallet({ initialBalance: 0 });
  await backend.db.query(
    `INSERT INTO account_transactions (user_id, to_account_id, amount, currency, transaction_type)
     SELECT $1, $2, 1, 'USD', 'deposit' FROM generate_series(1, 1205)`,
    [TEST_USER_ID, w],
  );
  const { transactions } = await call("list_transactions", { accountId: w, limit: 5000 });
  assert.equal(transactions.length, 1205);
  const snap = await call("get_account_month_snapshot", { monthKey: THIS_MONTH });
  assert.equal(snap.accounts[w].inflow.USD, 1205);
});

test("the database never receives a transaction with no currency", async () => {
  const { rows } = await backend.db.query(
    `SELECT count(*)::int AS c FROM account_transactions WHERE currency IS NULL`,
  );
  assert.equal(rows[0].c, 0);
});

test("every tool was exercised by this suite", async () => {
  const { tools } = await client.listTools();
  // Exercised above but named here so a new tool can't slip in untested.
  const missing = tools.map((t) => t.name).filter((name) => !called.has(name));
  assert.deepEqual(missing, []);
});
