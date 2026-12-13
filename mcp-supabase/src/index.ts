#!/usr/bin/env node
/**
 * Budgetability MCP server - LIVE Supabase edition (stdio).
 *
 * Operates on the production backend the web and mobile apps use, signed in
 * as your user, under RLS. Mirrors the apps' data-service semantics: balance
 * effects happen via account_transactions rows (DB triggers maintain the
 * per-currency account_balances and savings progress).
 *
 * Money rules, same as src/lib/data-service.ts:
 *  - Every movement names the currency it left. A null currency would be read
 *    as USD by the DB trigger, so insertTx refuses to write one.
 *  - Planning records (expenses.amount, plans, budgets, allocations, savings,
 *    forecast) are in the base currency. What was really paid is snapshotted in
 *    original_amount, original_currency and exchange_rate.
 *  - Refunds return exactly the native amount and currency that was taken.
 */
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  check,
  currentMonthKey,
  ensureUserId,
  money,
  newId,
  sanitizeLike,
  supabase,
} from "./client.js";
import {
  addMoney,
  addMonths,
  baseSnapshot,
  convert,
  convertAt,
  CURRENCY_CODES,
  type CurrencyCode,
  type CurrencySettings,
  DEFAULT_RATES,
  isCurrencyCode,
  type MoneyByCurrency,
  projectValue,
  rateBetween,
  refundsForDecrease,
  sumToBase,
  weekIndexOfDate,
} from "./currency.js";
import { startRegistryAnnouncer, type ToolMeta } from "./registry.js";
import { startHAnnounce } from "./h-register.js";

const SERVER_NAME = "budgetability-live";
const SERVER_VERSION = "0.2.0";

const server = new McpServer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
});

/**
 * Register a tool on the MCP server AND record its metadata so the server
 * can announce its components to an MCP registry (see registry.ts).
 */
const toolMetas: ToolMeta[] = [];
function tool<Args extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: Args,
  handler: ToolCallback<Args>,
): void {
  toolMetas.push({
    name,
    description,
    inputSchema: zodToJsonSchema(z.object(shape)),
  });
  server.tool(name, description, shape, handler);
}

// ------------------------------------------------------------------ schemas

const monthKeySchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'format "YYYY-MM"')
  .optional()
  .describe('Month in "YYYY-MM" format. Defaults to the current month.');

/** For looking a record up by id: only narrows when given. */
const lookupMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'format "YYYY-MM"')
  .optional()
  .describe('Optional "YYYY-MM" sanity check. The id alone is enough to find the record.');

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'format "YYYY-MM-DD"')
  .describe('Date in "YYYY-MM-DD" format');

const currencySchema = z.enum(CURRENCY_CODES);
const accountTypeSchema = z.enum(["checking", "savings", "credit", "cash", "other"]);

const exchangeRateSchema = z
  .number()
  .positive()
  .optional()
  .describe(
    "Rate actually applied, overriding Settings for this one record: base units per 1 unit of `currency` (e.g. about 0.2717 for AED when 1 USD = 3.68 AED).",
  );

const allowNegativeSchema = z
  .boolean()
  .optional()
  .describe(
    "Allow this to take the balance below zero. Off by default: an unfunded payment is refused, as in the app's dialogs.",
  );

const json = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const mk = (m?: string) => m ?? currentMonthKey();

/** First day of the month after a "YYYY-MM" key, as an ISO date string. */
function nextMonthStart(monthKey: string): string {
  const [y, m] = monthKey.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

const num = (v: unknown): number | undefined =>
  v === null || v === undefined ? undefined : Number(v);

// ----------------------------------------------------------- row mappers

const expenseJson = (r: Record<string, unknown>) => ({
  id: r.id,
  monthKey: r.month_key,
  date: r.date,
  amount: Number(r.amount), // always in the base display currency
  // What was really paid, when it was not the base currency
  originalAmount: num(r.original_amount),
  originalCurrency: r.original_currency ?? undefined,
  exchangeRate: num(r.exchange_rate),
  category: r.category ?? undefined,
  categoryId: r.category_id ?? undefined,
  accountId: r.account_id ?? undefined,
  note: r.note ?? undefined,
  inForecast: r.in_forecast ? true : undefined,
  forecastEnabled: r.forecast_enabled === false ? false : undefined,
  forecastFlowId: r.forecast_flow_id ?? undefined,
});

const planJson = (r: Record<string, unknown>) => ({
  id: r.id,
  monthKey: r.month_key,
  weekIndex: r.week_index,
  amount: Number(r.amount),
  category: r.category ?? undefined,
  categoryId: r.category_id ?? undefined,
  accountId: r.account_id ?? undefined,
  note: r.note ?? undefined,
  targetDate: r.target_date ?? undefined,
  inForecast: r.in_forecast ? true : undefined,
  forecastEnabled: r.forecast_enabled === false ? false : undefined,
  forecastFlowId: r.forecast_flow_id ?? undefined,
});

const transactionJson = (r: Record<string, unknown>) => ({
  id: r.id,
  fromAccountId: r.from_account_id ?? undefined,
  toAccountId: r.to_account_id ?? undefined,
  amount: Number(r.amount),
  currency: r.currency ?? undefined,
  toAmount: num(r.to_amount),
  toCurrency: r.to_currency ?? undefined,
  baseAmount: num(r.base_amount),
  exchangeRate: num(r.exchange_rate),
  transactionType: r.transaction_type,
  monthKey: r.month_key ?? undefined,
  savingsGoalId: r.savings_goal_id ?? undefined,
  note: r.note ?? undefined,
  inForecast: r.in_forecast ? true : undefined,
  forecastEnabled: r.forecast_enabled === false ? false : undefined,
  forecastFlowId: r.forecast_flow_id ?? undefined,
  createdAt: r.created_at,
});

const goalJson = (g: Record<string, unknown>) => ({
  id: g.id,
  name: g.name,
  targetAmount: Number(g.target_amount),
  currentAmount: Number(g.current_amount),
  imageUrl: g.image_url ?? undefined,
  deadline: g.deadline ?? undefined,
  color: g.color ?? undefined,
  isCompleted: !!g.is_completed,
  completedAt: g.completed_at ?? undefined,
});

// ---------------------------------------------------------- shared helpers

/**
 * Read every row of a query. PostgREST silently caps one response at 1000 rows,
 * so a single fetch would quietly drop history once it grows past that. The
 * builder must apply a stable order so rows can't shuffle across pages.
 */
async function allRows(
  build: (from: number, to: number) => PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>,
  what: string,
): Promise<Array<Record<string, any>>> {
  const PAGE = 1000;
  const out: Array<Record<string, any>> = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    check(error, what);
    const page = (data ?? []) as Array<Record<string, any>>;
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

/** Base currency and rates, with the same defaults the app falls back to. */
async function loadSettings(userId: string): Promise<CurrencySettings> {
  const [setRes, rateRes] = await Promise.all([
    supabase.from("user_settings").select("base_currency").eq("user_id", userId).maybeSingle(),
    supabase.from("exchange_rates").select("currency, rate").eq("user_id", userId),
  ]);
  check(setRes.error, "Loading settings failed");
  check(rateRes.error, "Loading exchange rates failed");
  const rates: CurrencySettings["rates"] = { USD: 1, ...DEFAULT_RATES };
  for (const r of rateRes.data ?? []) {
    if (isCurrencyCode(r.currency) && Number(r.rate) > 0) rates[r.currency] = Number(r.rate);
  }
  const base = setRes.data?.base_currency;
  return { baseCurrency: isCurrencyCode(base) ? base : "USD", rates };
}

type Wallet = {
  id: string;
  name: string;
  currency: CurrencyCode;
  currencies: CurrencyCode[];
  balances: MoneyByCurrency;
};

async function loadWallet(userId: string, accountId: string): Promise<Wallet> {
  const [accRes, balRes] = await Promise.all([
    supabase
      .from("accounts")
      .select("id, name, currency, currencies, current_balance")
      .eq("id", accountId)
      .eq("user_id", userId)
      .maybeSingle(),
    supabase
      .from("account_balances")
      .select("currency, current_balance")
      .eq("account_id", accountId)
      .eq("user_id", userId),
  ]);
  check(accRes.error, "Loading account failed");
  check(balRes.error, "Loading account balances failed");
  const a = accRes.data;
  if (!a) throw new Error(`Account not found: ${accountId}`);
  const primary: CurrencyCode = isCurrencyCode(a.currency) ? a.currency : "USD";
  const held = ((a.currencies ?? []) as unknown[]).filter(isCurrencyCode);
  const rows = balRes.data ?? [];
  const balances: MoneyByCurrency = {};
  for (const b of rows) {
    if (isCurrencyCode(b.currency)) balances[b.currency] = Number(b.current_balance);
  }
  // No balance rows yet: the app reads the legacy scalar under the primary.
  if (rows.length === 0) balances[primary] = Number(a.current_balance ?? 0);
  return {
    id: a.id as string,
    name: a.name as string,
    currency: primary,
    currencies: held.length ? held : [primary],
    balances,
  };
}

function requireHeld(w: Wallet, currency: CurrencyCode): void {
  if (!w.currencies.includes(currency)) {
    throw new Error(
      `${w.name} does not hold ${currency}. It holds ${w.currencies.join(", ")}.`,
    );
  }
}

/** Refuse a payment the balance can't cover, and say what else is there. */
function requireFunds(
  w: Wallet,
  currency: CurrencyCode,
  amount: number,
  allowNegative: boolean | undefined,
  alreadyCredited = 0,
): void {
  if (allowNegative) return;
  const available = money((w.balances[currency] ?? 0) + alreadyCredited);
  if (money(amount) <= available) return;
  const other = (Object.keys(w.balances) as CurrencyCode[])
    .filter((c) => c !== currency && (w.balances[c] ?? 0) > 0)
    .map((c) => `${c} ${w.balances[c]}`);
  throw new Error(
    `${w.name} has ${currency} ${available}, not enough for ${currency} ${money(amount)}.` +
      (other.length ? ` It also holds ${other.join(", ")}: pass that currency, or exchange first.` : "") +
      " Pass allowNegative: true to overdraw on purpose.",
  );
}

function requireNotFutureMonth(monthKey: string, what: string): void {
  if (monthKey > currentMonthKey()) {
    throw new Error(`Cannot ${what} in a future month (${monthKey}). Create a plan instead.`);
  }
}

/** Insert an account_transactions row; DB triggers apply the balance effects. */
async function insertTx(
  userId: string,
  tx: {
    fromAccountId?: string;
    toAccountId?: string;
    amount: number;
    type: string;
    // Required on purpose: the balance trigger reads null as USD.
    currency: CurrencyCode;
    monthKey?: string;
    savingsGoalId?: string;
    note?: string | null;
    inForecast?: boolean;
    toAmount?: number;
    toCurrency?: CurrencyCode;
    baseAmount?: number;
    exchangeRate?: number;
  },
): Promise<string> {
  const id = newId();
  // base_amount has a > 0 check; tiny LBP amounts can round to 0.00.
  const base = tx.baseAmount !== undefined ? money(tx.baseAmount) : undefined;
  const { error } = await supabase.from("account_transactions").insert({
    id,
    user_id: userId,
    from_account_id: tx.fromAccountId ?? null,
    to_account_id: tx.toAccountId ?? null,
    amount: money(tx.amount),
    transaction_type: tx.type,
    month_key: tx.monthKey ?? null,
    savings_goal_id: tx.savingsGoalId ?? null,
    note: tx.note ?? null,
    currency: tx.currency,
    to_amount: tx.toAmount !== undefined ? money(tx.toAmount) : null,
    to_currency: tx.toCurrency ?? null,
    base_amount: base && base > 0 ? base : null,
    exchange_rate: tx.exchangeRate ?? null,
    // Deposits only - a DB check constraint rejects the flag on other types.
    in_forecast: tx.inForecast ?? false,
  });
  check(error, "Recording account transaction failed");
  return id;
}

/**
 * Split a native amount into the fields an expense stores. `amount` is what the
 * budget sees (base); the original_* snapshot only exists for non-base payments.
 */
function paymentFields(
  s: CurrencySettings,
  native: number,
  currency: CurrencyCode,
  exchangeRate?: number,
): {
  amount: number;
  originalAmount: number | null;
  originalCurrency: CurrencyCode | null;
  exchangeRate: number | null;
} {
  const { baseAmount, rate } = baseSnapshot(s, native, currency, exchangeRate);
  const amount = money(baseAmount);
  if (!(amount > 0)) {
    throw new Error(`${currency} ${native} rounds to nothing in ${s.baseCurrency}`);
  }
  const nonBase = currency !== s.baseCurrency;
  return {
    amount,
    originalAmount: nonBase ? money(native) : null,
    originalCurrency: nonBase ? currency : null,
    exchangeRate: rate ?? null,
  };
}

async function findExpense(userId: string, id: string, monthKey?: string) {
  let q = supabase.from("expenses").select("*").eq("id", id).eq("user_id", userId);
  if (monthKey) q = q.eq("month_key", monthKey);
  const { data, error } = await q.maybeSingle();
  check(error, "Loading expense failed");
  if (!data) throw new Error("Expense not found");
  return data;
}

async function findPlan(userId: string, id: string, monthKey?: string) {
  let q = supabase.from("plans").select("*").eq("id", id).eq("user_id", userId);
  if (monthKey) q = q.eq("month_key", monthKey);
  const { data, error } = await q.maybeSingle();
  check(error, "Loading plan failed");
  if (!data) throw new Error("Plan not found");
  return data;
}

/** Net an account put into a month's budget, per currency, from the ledger. */
async function netAllocatedByCurrency(
  userId: string,
  accountId: string,
  monthKey: string,
): Promise<MoneyByCurrency> {
  const { data, error } = await supabase
    .from("account_transactions")
    .select("from_account_id, to_account_id, amount, currency, transaction_type")
    .eq("user_id", userId)
    .eq("month_key", monthKey)
    .eq("transaction_type", "budget_allocation")
    .or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);
  check(error, "Loading allocation history failed");
  let net: MoneyByCurrency = {};
  for (const t of data ?? []) {
    const code: CurrencyCode = isCurrencyCode(t.currency) ? t.currency : "USD";
    if (t.from_account_id === accountId) net = addMoney(net, code, Number(t.amount));
    if (t.to_account_id === accountId) net = addMoney(net, code, -Number(t.amount));
  }
  return net;
}

async function refundAllocation(
  userId: string,
  baseCurrency: CurrencyCode,
  accountId: string,
  monthKey: string,
  amountBase: number,
  note: string,
): Promise<void> {
  const net = await netAllocatedByCurrency(userId, accountId, monthKey);
  const refunds = refundsForDecrease(baseCurrency, net, amountBase, amountBase);
  for (const refund of refunds) {
    await insertTx(userId, {
      toAccountId: accountId,
      amount: refund.amount,
      currency: refund.currency,
      baseAmount: refunds.length === 1 ? amountBase : undefined,
      type: "budget_allocation",
      monthKey,
      note,
    });
  }
}

/** Delete one allocation and refund exactly what it took, per currency. */
async function removeAllocation(
  userId: string,
  baseCurrency: CurrencyCode,
  accountId: string,
  monthKey: string,
): Promise<number | null> {
  const { data: row, error } = await supabase
    .from("budget_allocations")
    .select("amount")
    .eq("user_id", userId)
    .eq("account_id", accountId)
    .eq("month_key", monthKey)
    .maybeSingle();
  check(error, "Loading allocation failed");
  if (!row) return null;
  const amount = Number(row.amount);
  // Read the ledger before deleting, then refund.
  const { error: delErr } = await supabase
    .from("budget_allocations")
    .delete()
    .eq("user_id", userId)
    .eq("account_id", accountId)
    .eq("month_key", monthKey);
  check(delErr, "Removing allocation failed");
  await refundAllocation(
    userId,
    baseCurrency,
    accountId,
    monthKey,
    amount,
    "Allocation removed - refunded to account",
  );
  return amount;
}

// ------------------------------------------------------------- month / budget

tool(
  "get_month_summary",
  "Get the full summary for a month: budget, total spent, total planned, money left now, money left after planned expenses, and spending grouped by category.",
  { monthKey: monthKeySchema },
  async ({ monthKey }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const [budgetRes, expRes, planRes, catRes] = await Promise.all([
      supabase.from("budgets").select("amount").eq("user_id", userId).eq("month_key", m).maybeSingle(),
      supabase.from("expenses").select("*").eq("user_id", userId).eq("month_key", m),
      supabase.from("plans").select("amount").eq("user_id", userId).eq("month_key", m),
      supabase.from("categories").select("id, name").eq("user_id", userId),
    ]);
    check(budgetRes.error, "Loading budget failed");
    check(expRes.error, "Loading expenses failed");
    check(planRes.error, "Loading plans failed");
    check(catRes.error, "Loading categories failed");

    const budget = Number(budgetRes.data?.amount ?? 0);
    const expenses = expRes.data ?? [];
    const totalSpent = money(expenses.reduce((s, e) => s + Number(e.amount), 0));
    const totalPlanned = money((planRes.data ?? []).reduce((s, p) => s + Number(p.amount), 0));
    const catName = new Map((catRes.data ?? []).map((c) => [c.id as string, c.name as string]));
    // Old expenses carry free-text categories in mixed case ("groceries" vs
    // "Groceries"). Fold case-insensitively and prefer the registry's casing.
    const canonical = new Map(
      (catRes.data ?? []).map((c) => [(c.name as string).toLowerCase(), c.name as string]),
    );
    const byCategory = new Map<string, { total: number; count: number }>();
    for (const e of expenses) {
      const raw =
        (e.category_id && catName.get(e.category_id)) || e.category || "Uncategorized";
      const name = canonical.get(String(raw).toLowerCase()) ?? raw;
      const cur = byCategory.get(name) ?? { total: 0, count: 0 };
      cur.total = money(cur.total + Number(e.amount));
      cur.count += 1;
      byCategory.set(name, cur);
    }
    return json({
      monthKey: m,
      budget,
      totalSpent,
      totalPlanned,
      leftNow: money(Math.max(0, budget - totalSpent)),
      leftAfterPlanned: money(budget - totalSpent - totalPlanned),
      expenseCount: expenses.length,
      planCount: planRes.data?.length ?? 0,
      byCategory: [...byCategory.entries()]
        .map(([category, v]) => ({ category, ...v }))
        .sort((a, b) => b.total - a.total),
    });
  },
);

tool(
  "set_budget",
  "Set the total budget amount for a month.",
  { monthKey: monthKeySchema, amount: z.number().min(0).describe("Budget amount") },
  async ({ monthKey, amount }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const { error } = await supabase
      .from("budgets")
      .upsert(
        { user_id: userId, month_key: m, amount: money(amount) },
        { onConflict: "user_id,month_key" },
      );
    check(error, "Saving budget failed");
    return json({ monthKey: m, amount: money(amount) });
  },
);

tool(
  "list_budgets",
  "List the budget of every month in a range.",
  {
    fromMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('First month "YYYY-MM"'),
    toMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('Last month "YYYY-MM"'),
  },
  async ({ fromMonth, toMonth }) => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("budgets")
      .select("month_key, amount")
      .eq("user_id", userId)
      .gte("month_key", fromMonth)
      .lte("month_key", toMonth)
      .order("month_key");
    check(error, "Loading budgets failed");
    return json({
      budgets: (data ?? []).map((b) => ({ monthKey: b.month_key, amount: Number(b.amount) })),
    });
  },
);

tool(
  "clear_month",
  "Wipe a month: refunds its budget allocations to their accounts, then deletes its allocations, budget, expenses and plans. Same as the app's Clear Month: deleted expenses are NOT refunded to accounts. Dry-run by default; pass apply: true to do it.",
  { monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), apply: z.boolean().optional() },
  async ({ monthKey, apply }) => {
    const userId = await ensureUserId();
    const [allocRes, budRes, expRes, planRes] = await Promise.all([
      supabase.from("budget_allocations").select("account_id, amount").eq("user_id", userId).eq("month_key", monthKey),
      supabase.from("budgets").select("amount").eq("user_id", userId).eq("month_key", monthKey).maybeSingle(),
      supabase.from("expenses").select("amount").eq("user_id", userId).eq("month_key", monthKey),
      supabase.from("plans").select("amount").eq("user_id", userId).eq("month_key", monthKey),
    ]);
    check(allocRes.error, "Loading allocations failed");
    check(budRes.error, "Loading budget failed");
    check(expRes.error, "Loading expenses failed");
    check(planRes.error, "Loading plans failed");
    const preview = {
      monthKey,
      budget: Number(budRes.data?.amount ?? 0),
      expenses: expRes.data?.length ?? 0,
      expensesTotal: money((expRes.data ?? []).reduce((s, e) => s + Number(e.amount), 0)),
      plans: planRes.data?.length ?? 0,
      allocationsToRefund: (allocRes.data ?? []).map((a) => ({
        accountId: a.account_id,
        amount: Number(a.amount),
      })),
    };
    if (!apply) return json({ applied: false, ...preview });

    const { baseCurrency } = await loadSettings(userId);
    for (const a of allocRes.data ?? []) {
      await refundAllocation(
        userId,
        baseCurrency,
        a.account_id as string,
        monthKey,
        Number(a.amount),
        "Month cleared - allocation refunded",
      );
    }
    for (const table of ["budget_allocations", "budgets", "expenses", "plans"]) {
      const { error } = await supabase
        .from(table)
        .delete()
        .eq("user_id", userId)
        .eq("month_key", monthKey);
      check(error, `Clearing ${table} failed`);
    }
    return json({ applied: true, ...preview });
  },
);

// ----------------------------------------------------------------- expenses

tool(
  "list_expenses",
  "List all expenses recorded in a month.",
  { monthKey: monthKeySchema },
  async ({ monthKey }) => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("expenses")
      .select("*")
      .eq("user_id", userId)
      .eq("month_key", mk(monthKey))
      .order("date", { ascending: true });
    check(error, "Loading expenses failed");
    return json({ expenses: (data ?? []).map(expenseJson) });
  },
);

tool(
  "add_expense",
  "Record an expense in the live app. If accountId is given, the amount leaves that account's `currency` balance (visible immediately in the apps). Refused when the balance can't cover it, unless allowNegative is set. Future months are refused: create a plan instead.",
  {
    date: dateSchema,
    amount: z.number().positive().describe("Amount in `currency`"),
    currency: currencySchema
      .optional()
      .describe("Currency actually paid. Defaults to the account's primary currency, or the base currency with no account."),
    exchangeRate: exchangeRateSchema,
    category: z.string().optional().describe("Category name (free text)"),
    categoryId: z.string().uuid().optional().describe("Category id (preferred when known)"),
    accountId: z.string().uuid().optional().describe("Account to pay from"),
    note: z.string().optional(),
    inForecast: z
      .boolean()
      .optional()
      .describe(
        "Mark 'Show in Forecast': the expense also appears on the Forecast page as an outflow in its month. Off unless set.",
      ),
    forecastEnabled: z.boolean().optional().describe("Forecast card on/off. Default on."),
    allowNegative: allowNegativeSchema,
  },
  async (args) => {
    const userId = await ensureUserId();
    const monthKey = args.date.slice(0, 7);
    requireNotFutureMonth(monthKey, "add an expense");
    const settings = await loadSettings(userId);
    const wallet = args.accountId ? await loadWallet(userId, args.accountId) : null;
    const currency = args.currency ?? wallet?.currency ?? settings.baseCurrency;
    if (wallet) {
      requireHeld(wallet, currency);
      requireFunds(wallet, currency, args.amount, args.allowNegative);
    }
    const pay = paymentFields(settings, args.amount, currency, args.exchangeRate);
    const id = newId();
    const { error } = await supabase.from("expenses").insert({
      id,
      user_id: userId,
      month_key: monthKey,
      date: args.date,
      amount: pay.amount,
      original_amount: pay.originalAmount,
      original_currency: pay.originalCurrency,
      exchange_rate: pay.exchangeRate,
      category: args.category ?? null,
      category_id: args.categoryId ?? null,
      account_id: args.accountId ?? null,
      note: args.note ?? null,
      in_forecast: args.inForecast ?? false,
      forecast_enabled: args.forecastEnabled !== false,
    });
    check(error, "Adding expense failed");
    if (args.accountId) {
      await insertTx(userId, {
        fromAccountId: args.accountId,
        amount: args.amount,
        currency,
        baseAmount: pay.amount,
        exchangeRate: pay.exchangeRate ?? undefined,
        type: "expense",
        monthKey,
        note: args.note || args.category || "Expense",
      });
    }
    return json({
      id,
      monthKey,
      date: args.date,
      amount: pay.amount,
      paid: { amount: money(args.amount), currency },
      exchangeRate: pay.exchangeRate ?? undefined,
    });
  },
);

tool(
  "update_expense",
  "Update an existing expense. `amount` is in the currency the expense was paid in unless `currency` is given. Account balances are reconciled in native currency when the paid amount, currency or account changes; other edits leave the ledger alone. Moving the date to another month moves the expense to that month.",
  {
    monthKey: lookupMonthSchema,
    expenseId: z.string().uuid(),
    date: dateSchema.optional(),
    amount: z.number().positive().optional().describe("New paid amount, in `currency`"),
    currency: currencySchema.optional().describe("New paid currency. Omit to keep the current one."),
    exchangeRate: exchangeRateSchema,
    category: z.string().nullable().optional(),
    categoryId: z.string().uuid().nullable().optional(),
    accountId: z.string().uuid().nullable().optional().describe("Account that paid; null detaches it (and refunds)"),
    note: z.string().nullable().optional(),
    inForecast: z.boolean().optional(),
    forecastEnabled: z.boolean().optional(),
    allowNegative: allowNegativeSchema,
  },
  async ({ monthKey, expenseId, allowNegative, ...u }) => {
    const userId = await ensureUserId();
    const old = await findExpense(userId, expenseId, monthKey);
    const settings = await loadSettings(userId);
    const base = settings.baseCurrency;

    const oldBase = Number(old.amount);
    const oldNative = Number(old.original_amount ?? old.amount);
    const oldCurrency: CurrencyCode = isCurrencyCode(old.original_currency)
      ? old.original_currency
      : base;
    const oldAccount: string | null = old.account_id ?? null;
    const oldMonth: string = old.month_key;

    const newAccount = u.accountId !== undefined ? u.accountId : oldAccount;
    const newMonth = u.date ? u.date.slice(0, 7) : oldMonth;
    if (newMonth !== oldMonth) requireNotFutureMonth(newMonth, "move an expense");

    const moneyEdit =
      u.amount !== undefined || u.currency !== undefined || u.exchangeRate !== undefined;
    const newCurrency = u.currency ?? oldCurrency;
    // Same currency keeps the rate it was paid at; a new currency re-rates.
    const keptRate =
      newCurrency === oldCurrency && old.exchange_rate != null
        ? Number(old.exchange_rate)
        : undefined;
    const newRate = u.exchangeRate ?? keptRate;
    const newNative =
      u.amount !== undefined
        ? money(u.amount)
        : newCurrency === oldCurrency
          ? oldNative
          : // Only the currency changed: pay the same base value in the new one.
            money(oldBase * rateBetween(settings, base, newCurrency));
    const pay = moneyEdit ? paymentFields(settings, newNative, newCurrency, newRate) : null;

    const balanceChange =
      newAccount !== oldAccount ||
      (moneyEdit && (newNative !== oldNative || newCurrency !== oldCurrency));

    if (balanceChange && newAccount) {
      const wallet = await loadWallet(userId, newAccount);
      requireHeld(wallet, newCurrency);
      const credit = newAccount === oldAccount && newCurrency === oldCurrency ? oldNative : 0;
      requireFunds(wallet, newCurrency, newNative, allowNegative, credit);
    }

    const patch: Record<string, unknown> = {};
    if (pay) {
      patch.amount = pay.amount;
      patch.original_amount = pay.originalAmount;
      patch.original_currency = pay.originalCurrency;
      patch.exchange_rate = pay.exchangeRate;
    }
    if (u.date !== undefined) {
      patch.date = u.date;
      patch.month_key = newMonth;
    }
    if (u.category !== undefined) patch.category = u.category;
    if (u.categoryId !== undefined) patch.category_id = u.categoryId;
    if (u.accountId !== undefined) patch.account_id = u.accountId;
    if (u.note !== undefined) patch.note = u.note;
    if (u.inForecast !== undefined) {
      patch.in_forecast = u.inForecast;
      // A record has one home on the forecast, and the DB enforces it.
      if (u.inForecast) patch.forecast_flow_id = null;
    }
    if (u.forecastEnabled !== undefined) patch.forecast_enabled = u.forecastEnabled;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");

    const { error } = await supabase
      .from("expenses")
      .update(patch)
      .eq("id", expenseId)
      .eq("user_id", userId);
    check(error, "Updating expense failed");

    if (balanceChange && oldAccount) {
      await insertTx(userId, {
        toAccountId: oldAccount,
        amount: oldNative,
        currency: oldCurrency,
        baseAmount: oldBase,
        exchangeRate: old.exchange_rate != null ? Number(old.exchange_rate) : undefined,
        type: "expense",
        monthKey: oldMonth,
        note: "Expense updated - old amount refunded",
      });
    }
    if (balanceChange && newAccount) {
      await insertTx(userId, {
        fromAccountId: newAccount,
        amount: newNative,
        currency: newCurrency,
        baseAmount: pay?.amount ?? oldBase,
        exchangeRate: (pay ? pay.exchangeRate : keptRate) ?? undefined,
        type: "expense",
        monthKey: newMonth,
        note: "Expense updated - new amount deducted",
      });
    }
    return json({ updated: expenseId, balancesAdjusted: balanceChange });
  },
);

tool(
  "delete_expense",
  "Delete an expense. If it was paid from an account, exactly what was paid is refunded, in the currency it was paid in.",
  { monthKey: lookupMonthSchema, expenseId: z.string().uuid() },
  async ({ monthKey, expenseId }) => {
    const userId = await ensureUserId();
    const old = await findExpense(userId, expenseId, monthKey);
    const { baseCurrency } = await loadSettings(userId);
    const { error } = await supabase
      .from("expenses")
      .delete()
      .eq("id", expenseId)
      .eq("user_id", userId);
    check(error, "Deleting expense failed");
    if (old.account_id) {
      await insertTx(userId, {
        toAccountId: old.account_id,
        amount: Number(old.original_amount ?? old.amount),
        currency: isCurrencyCode(old.original_currency) ? old.original_currency : baseCurrency,
        baseAmount: Number(old.amount),
        type: "expense",
        monthKey: old.month_key,
        note: `Refund: ${old.note || old.category || "Expense deleted"}`,
      });
    }
    return json({ deleted: expenseId });
  },
);

tool(
  "search_expenses",
  'Search expenses across months by note/category text (e.g. "when did I last pay the mechanic"). Returns newest first.',
  {
    query: z.string().optional().describe("Text to match in note or category"),
    fromMonth: monthKeySchema.describe('Earliest month "YYYY-MM" (inclusive)'),
    toMonth: monthKeySchema.describe('Latest month "YYYY-MM" (inclusive)'),
    limit: z.number().int().positive().max(5000).optional().describe("Default 500"),
  },
  async ({ query, fromMonth, toMonth, limit }) => {
    const userId = await ensureUserId();
    const term = query ? sanitizeLike(query) : "";
    const rows = await allRows((from, to) => {
      let q = supabase.from("expenses").select("*").eq("user_id", userId);
      if (fromMonth) q = q.gte("month_key", fromMonth);
      if (toMonth) q = q.lte("month_key", toMonth);
      if (term) q = q.or(`note.ilike.%${term}%,category.ilike.%${term}%`);
      return q.order("date", { ascending: false }).order("id").range(from, to);
    }, "Searching expenses failed");
    return json({ expenses: rows.slice(0, limit ?? 500).map(expenseJson) });
  },
);

// -------------------------------------------------------------------- plans

tool(
  "list_plans",
  "List planned (not yet paid) expenses for a month.",
  { monthKey: monthKeySchema },
  async ({ monthKey }) => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("plans")
      .select("*")
      .eq("user_id", userId)
      .eq("month_key", mk(monthKey))
      .order("week_index");
    check(error, "Loading plans failed");
    return json({ plans: (data ?? []).map(planJson) });
  },
);

tool(
  "add_plan",
  "Add a planned expense (something you intend to pay but haven't yet). Amount is in the base currency. The month and calendar week follow targetDate unless given.",
  {
    monthKey: monthKeySchema.describe('Month "YYYY-MM". Defaults to targetDate\'s month, else the current month.'),
    amount: z.number().positive(),
    weekIndex: z.number().int().min(0).max(5).optional().describe("Week of the month, 0-based. Defaults to targetDate's week, else 0."),
    targetDate: dateSchema.optional(),
    category: z.string().optional(),
    categoryId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional().describe("Account it will be paid from"),
    note: z.string().optional(),
    inForecast: z
      .boolean()
      .optional()
      .describe(
        "Mark 'Show in Forecast': the plan appears on the Forecast page as an outflow, and stays there once it's marked paid. Off unless set.",
      ),
    forecastEnabled: z.boolean().optional().describe("Forecast card on/off. Default on."),
  },
  async ({ monthKey, ...b }) => {
    const userId = await ensureUserId();
    const id = newId();
    const month = monthKey ?? b.targetDate?.slice(0, 7) ?? currentMonthKey();
    const week = b.weekIndex ?? (b.targetDate ? weekIndexOfDate(b.targetDate) : 0);
    const { error } = await supabase.from("plans").insert({
      id,
      user_id: userId,
      month_key: month,
      week_index: week,
      amount: money(b.amount),
      category: b.category ?? null,
      category_id: b.categoryId ?? null,
      account_id: b.accountId ?? null,
      note: b.note ?? null,
      target_date: b.targetDate ?? null,
      in_forecast: b.inForecast ?? false,
      forecast_enabled: b.forecastEnabled !== false,
    });
    check(error, "Adding plan failed");
    return json({ id, ...b, monthKey: month, weekIndex: week, amount: money(b.amount) });
  },
);

tool(
  "update_plan",
  "Edit a planned (unpaid) expense in place: amount, category, account, week, target date, note or forecast flags. No balance effects (a plan only moves money when marked paid). A target date in another month moves the plan there. Omitted fields are left unchanged.",
  {
    monthKey: lookupMonthSchema,
    planId: z.string().uuid(),
    amount: z.number().positive().optional(),
    weekIndex: z.number().int().min(0).max(5).optional().describe("Week of the month, 0-based"),
    targetDate: dateSchema.nullable().optional(),
    category: z.string().nullable().optional(),
    categoryId: z.string().uuid().nullable().optional(),
    accountId: z.string().uuid().nullable().optional().describe("Account it will be paid from"),
    note: z.string().nullable().optional(),
    inForecast: z.boolean().optional(),
    forecastEnabled: z.boolean().optional(),
  },
  async ({ monthKey, planId, ...u }) => {
    const userId = await ensureUserId();
    await findPlan(userId, planId, monthKey);
    const patch: Record<string, unknown> = {};
    if (u.amount !== undefined) patch.amount = money(u.amount);
    if (u.targetDate !== undefined) {
      patch.target_date = u.targetDate;
      if (u.targetDate) {
        patch.month_key = u.targetDate.slice(0, 7);
        patch.week_index = weekIndexOfDate(u.targetDate);
      }
    }
    if (u.weekIndex !== undefined) patch.week_index = u.weekIndex;
    if (u.category !== undefined) patch.category = u.category;
    if (u.categoryId !== undefined) patch.category_id = u.categoryId;
    if (u.accountId !== undefined) patch.account_id = u.accountId;
    if (u.note !== undefined) patch.note = u.note;
    if (u.inForecast !== undefined) {
      patch.in_forecast = u.inForecast;
      if (u.inForecast) patch.forecast_flow_id = null;
    }
    if (u.forecastEnabled !== undefined) patch.forecast_enabled = u.forecastEnabled;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error } = await supabase
      .from("plans")
      .update(patch)
      .eq("id", planId)
      .eq("user_id", userId);
    check(error, "Updating plan failed");
    return json({ updated: planId });
  },
);

tool(
  "mark_plan_paid",
  "Convert a plan into a real expense: records what was really paid, deducts the account, carries the forecast flags across, and removes the plan. Refused when the balance can't cover it, unless allowNegative is set. To pay from another balance of a multi-currency wallet (say AED), pass `currency`: the plan's amount converts unless you give paidAmount. Future months are refused.",
  {
    monthKey: lookupMonthSchema,
    planId: z.string().uuid(),
    date: dateSchema.optional().describe("Payment date; defaults to the plan's target date or today"),
    currency: currencySchema
      .optional()
      .describe("Currency actually paid. Defaults to the base currency when the account holds it, else its primary."),
    paidAmount: z
      .number()
      .positive()
      .optional()
      .describe("What was really paid, in `currency`. The plan's figure is only an estimate; defaults to it."),
    exchangeRate: exchangeRateSchema,
    allowNegative: allowNegativeSchema,
  },
  async ({ monthKey, planId, date, currency, paidAmount, exchangeRate, allowNegative }) => {
    const userId = await ensureUserId();
    const plan = await findPlan(userId, planId, monthKey);
    const payDate: string =
      date ?? plan.target_date ?? new Date().toISOString().slice(0, 10);
    const expenseMonth = payDate.slice(0, 7);
    if (expenseMonth > currentMonthKey()) {
      throw new Error("Cannot mark a future-month plan as paid");
    }

    const settings = await loadSettings(userId);
    const base = settings.baseCurrency;
    const wallet = plan.account_id ? await loadWallet(userId, plan.account_id) : null;
    const payCurrency =
      currency ?? (wallet && !wallet.currencies.includes(base) ? wallet.currency : base);
    const rate =
      exchangeRate && exchangeRate > 0 ? exchangeRate : rateBetween(settings, payCurrency, base);
    const native =
      paidAmount !== undefined
        ? money(paidAmount)
        : payCurrency === base
          ? Number(plan.amount)
          : money(Number(plan.amount) / rate);
    if (wallet) {
      requireHeld(wallet, payCurrency);
      requireFunds(wallet, payCurrency, native, allowNegative);
    }
    const pay = paymentFields(settings, native, payCurrency, exchangeRate);

    const expenseId = newId();
    const { error: insErr } = await supabase.from("expenses").insert({
      id: expenseId,
      user_id: userId,
      month_key: expenseMonth,
      date: payDate,
      amount: pay.amount,
      original_amount: pay.originalAmount,
      original_currency: pay.originalCurrency,
      exchange_rate: pay.exchangeRate,
      category: plan.category,
      category_id: plan.category_id,
      account_id: plan.account_id,
      note: plan.note,
      // Without this the flow would silently drop off the forecast the moment
      // the bill was settled.
      in_forecast: !!plan.in_forecast,
      forecast_enabled: plan.forecast_enabled !== false,
    });
    check(insErr, "Creating expense from plan failed");
    if (plan.account_id) {
      await insertTx(userId, {
        fromAccountId: plan.account_id,
        amount: native,
        currency: payCurrency,
        baseAmount: pay.amount,
        exchangeRate: pay.exchangeRate ?? undefined,
        type: "expense",
        monthKey: expenseMonth,
        note: plan.note || plan.category || "Plan paid",
      });
    }
    const { error: delErr } = await supabase
      .from("plans")
      .delete()
      .eq("id", planId)
      .eq("user_id", userId);
    check(delErr, "Removing paid plan failed");
    return json({
      expenseId,
      date: payDate,
      amount: pay.amount,
      paid: { amount: native, currency: payCurrency },
      exchangeRate: pay.exchangeRate ?? undefined,
      inForecast: !!plan.in_forecast || undefined,
    });
  },
);

tool(
  "delete_plan",
  "Delete a planned expense.",
  { monthKey: lookupMonthSchema, planId: z.string().uuid() },
  async ({ monthKey, planId }) => {
    const userId = await ensureUserId();
    await findPlan(userId, planId, monthKey);
    const { error } = await supabase
      .from("plans")
      .delete()
      .eq("id", planId)
      .eq("user_id", userId);
    check(error, "Deleting plan failed");
    return json({ deleted: planId });
  },
);

// ------------------------------------------------------------------- drafts

const draftJson = (r: Record<string, unknown>) => ({
  id: r.id,
  note: r.note,
  amount: num(r.amount),
  category: r.category ?? undefined,
  accountId: r.account_id ?? undefined,
  date: r.date ?? undefined,
});

tool("list_drafts", "List quick-capture draft notes.", {}, async () => {
  const userId = await ensureUserId();
  const { data, error } = await supabase
    .from("drafts")
    .select("*")
    .eq("user_id", userId)
    .order("created_at");
  check(error, "Loading drafts failed");
  return json({ drafts: (data ?? []).map(draftJson) });
});

tool(
  "add_draft",
  "Add a draft note: a rough entry to turn into an expense or plan later. No balance effects.",
  {
    note: z.string().min(1),
    amount: z.number().positive().optional(),
    category: z.string().optional(),
    accountId: z.string().uuid().optional(),
    date: dateSchema.optional(),
  },
  async (b) => {
    const userId = await ensureUserId();
    const id = newId();
    const { error } = await supabase.from("drafts").insert({
      id,
      user_id: userId,
      note: b.note,
      amount: b.amount !== undefined ? money(b.amount) : null,
      category: b.category ?? null,
      account_id: b.accountId ?? null,
      date: b.date ?? null,
    });
    check(error, "Adding draft failed");
    return json({ id, ...b });
  },
);

tool(
  "update_draft",
  "Edit a draft note. Omitted fields are left unchanged; null clears a field.",
  {
    draftId: z.string().uuid(),
    note: z.string().min(1).optional(),
    amount: z.number().positive().nullable().optional(),
    category: z.string().nullable().optional(),
    accountId: z.string().uuid().nullable().optional(),
    date: dateSchema.nullable().optional(),
  },
  async ({ draftId, ...u }) => {
    const userId = await ensureUserId();
    const patch: Record<string, unknown> = {};
    if (u.note !== undefined) patch.note = u.note;
    if (u.amount !== undefined) patch.amount = u.amount === null ? null : money(u.amount);
    if (u.category !== undefined) patch.category = u.category;
    if (u.accountId !== undefined) patch.account_id = u.accountId;
    if (u.date !== undefined) patch.date = u.date;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error, count } = await supabase
      .from("drafts")
      .update(patch, { count: "exact" })
      .eq("id", draftId)
      .eq("user_id", userId);
    check(error, "Updating draft failed");
    if (!count) throw new Error("Draft not found");
    return json({ updated: draftId });
  },
);

tool(
  "delete_draft",
  "Delete a draft note.",
  { draftId: z.string().uuid() },
  async ({ draftId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("drafts")
      .delete({ count: "exact" })
      .eq("id", draftId)
      .eq("user_id", userId);
    check(error, "Deleting draft failed");
    if (!count) throw new Error("Draft not found");
    return json({ deleted: draftId });
  },
);

tool(
  "clear_all_drafts",
  "Delete every draft note. Requires confirm: true.",
  { confirm: z.literal(true) },
  async () => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("drafts")
      .delete({ count: "exact" })
      .eq("user_id", userId);
    check(error, "Clearing drafts failed");
    return json({ deleted: count ?? 0 });
  },
);

// --------------------------------------------------------------- categories

const DEFAULT_CATEGORIES = [
  { name: "Groceries", color: "#22c55e", icon: "shopping-cart", sortOrder: 0 },
  { name: "Household", color: "#8b5cf6", icon: "home", sortOrder: 1 },
  { name: "Transport", color: "#3b82f6", icon: "car", sortOrder: 2 },
  { name: "Eating Out", color: "#f97316", icon: "utensils", sortOrder: 3 },
  { name: "Health", color: "#ef4444", icon: "heart-pulse", sortOrder: 4 },
  { name: "Gifts", color: "#ec4899", icon: "gift", sortOrder: 5 },
  { name: "Bills", color: "#eab308", icon: "receipt", sortOrder: 6 },
  { name: "Other", color: "#6b7280", icon: "more-horizontal", sortOrder: 7 },
];

tool(
  "list_categories",
  "List the user's expense categories (id, name, color, icon).",
  {},
  async () => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("categories")
      .select("id, name, color, icon, sort_order, is_default")
      .eq("user_id", userId)
      .order("sort_order");
    check(error, "Loading categories failed");
    return json({ categories: data ?? [] });
  },
);

tool(
  "create_category",
  "Create an expense category. It goes last unless sortOrder is given.",
  {
    name: z.string().min(1),
    color: z.string().describe('Hex color, e.g. "#ef4444"'),
    icon: z.string().describe('Lucide icon name, e.g. "shopping-cart"'),
    sortOrder: z.number().int().optional(),
  },
  async (b) => {
    const userId = await ensureUserId();
    const id = newId();
    let sortOrder = b.sortOrder;
    if (sortOrder === undefined) {
      const { data, error } = await supabase
        .from("categories")
        .select("sort_order")
        .eq("user_id", userId)
        .order("sort_order", { ascending: false })
        .limit(1);
      check(error, "Loading categories failed");
      sortOrder = data?.length ? Number(data[0].sort_order) + 1 : 0;
    }
    const { error } = await supabase.from("categories").insert({
      id,
      user_id: userId,
      name: b.name,
      color: b.color,
      icon: b.icon,
      sort_order: sortOrder,
      is_default: false,
    });
    check(error, "Creating category failed");
    return json({ id, ...b, sortOrder });
  },
);

tool(
  "update_category",
  "Rename a category or change its color/icon. Expenses keep pointing at it by id.",
  {
    categoryId: z.string().uuid(),
    name: z.string().min(1).optional(),
    color: z.string().optional(),
    icon: z.string().optional(),
  },
  async ({ categoryId, ...u }) => {
    const userId = await ensureUserId();
    const patch: Record<string, unknown> = {};
    if (u.name !== undefined) patch.name = u.name;
    if (u.color !== undefined) patch.color = u.color;
    if (u.icon !== undefined) patch.icon = u.icon;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error, count } = await supabase
      .from("categories")
      .update(patch, { count: "exact" })
      .eq("id", categoryId)
      .eq("user_id", userId);
    check(error, "Updating category failed");
    if (!count) throw new Error("Category not found");
    return json({ updated: categoryId });
  },
);

tool(
  "delete_category",
  "Delete a category. Expenses that used it are kept but become uncategorized, as in the app.",
  { categoryId: z.string().uuid() },
  async ({ categoryId }) => {
    const userId = await ensureUserId();
    const { data: cat, error: catErr } = await supabase
      .from("categories")
      .select("name")
      .eq("id", categoryId)
      .eq("user_id", userId)
      .maybeSingle();
    check(catErr, "Loading category failed");
    if (!cat) throw new Error("Category not found");

    // Detach first so nothing is left pointing at a missing category.
    const { error: idErr } = await supabase
      .from("expenses")
      .update({ category_id: null })
      .eq("user_id", userId)
      .eq("category_id", categoryId);
    check(idErr, "Detaching expenses failed");
    const { error: nameErr } = await supabase
      .from("expenses")
      .update({ category: null })
      .eq("user_id", userId)
      .eq("category", cat.name)
      .is("category_id", null);
    check(nameErr, "Detaching free-text expenses failed");
    const { error } = await supabase
      .from("categories")
      .delete()
      .eq("id", categoryId)
      .eq("user_id", userId);
    check(error, "Deleting category failed");
    return json({ deleted: categoryId });
  },
);

tool(
  "reorder_categories",
  "Set the category display order: pass ids in the order wanted.",
  { orderedIds: z.array(z.string().uuid()).min(1) },
  async ({ orderedIds }) => {
    const userId = await ensureUserId();
    for (let i = 0; i < orderedIds.length; i++) {
      const { error } = await supabase
        .from("categories")
        .update({ sort_order: i })
        .eq("id", orderedIds[i])
        .eq("user_id", userId);
      check(error, "Reordering categories failed");
    }
    return json({ reordered: orderedIds.length });
  },
);

tool(
  "seed_default_categories",
  "Add any of the app's default categories that are missing (matched by name, ignoring case). Existing ones are untouched.",
  {},
  async () => {
    const userId = await ensureUserId();
    const { data, error } = await supabase.from("categories").select("name").eq("user_id", userId);
    check(error, "Loading categories failed");
    const existing = new Set((data ?? []).map((c) => String(c.name).toLowerCase()));
    const missing = DEFAULT_CATEGORIES.filter((c) => !existing.has(c.name.toLowerCase()));
    if (missing.length) {
      const { error: insErr } = await supabase.from("categories").insert(
        missing.map((c) => ({
          id: newId(),
          user_id: userId,
          name: c.name,
          color: c.color,
          icon: c.icon,
          sort_order: c.sortOrder,
          is_default: true,
        })),
      );
      check(insErr, "Seeding categories failed");
    }
    return json({ added: missing.map((c) => c.name) });
  },
);

tool(
  "normalize_expense_categories",
  "Bulk cleanup: attach expenses that only carry free-text categories to the matching registry category (case-insensitive), fixing splits like 'groceries' vs 'Groceries'. Optionally remap named categories to another (e.g. everything texted 'food' onto Groceries). Dry-run by default; pass apply: true to write.",
  {
    fromMonth: monthKeySchema.describe('Earliest month "YYYY-MM" (inclusive); defaults to all history'),
    toMonth: monthKeySchema.describe('Latest month "YYYY-MM" (inclusive)'),
    remap: z
      .record(z.string())
      .optional()
      .describe('Extra text-to-category mappings, e.g. {"food": "Groceries"} (values are registry category names)'),
    apply: z.boolean().optional().describe("Actually write the changes (default false: report only)"),
  },
  async ({ fromMonth, toMonth, remap, apply }) => {
    const userId = await ensureUserId();
    const { data: cats, error: catErr } = await supabase
      .from("categories")
      .select("id, name")
      .eq("user_id", userId);
    check(catErr, "Loading categories failed");
    const byLower = new Map(
      (cats ?? []).map((c) => [(c.name as string).toLowerCase(), { id: c.id as string, name: c.name as string }]),
    );
    for (const [from, to] of Object.entries(remap ?? {})) {
      const target = byLower.get(to.toLowerCase());
      if (!target) throw new Error(`remap target "${to}" is not a category`);
      byLower.set(from.toLowerCase(), target);
    }

    const rows = await allRows((from, to) => {
      let q = supabase
        .from("expenses")
        .select("id, month_key, category, category_id")
        .eq("user_id", userId)
        .is("category_id", null)
        .not("category", "is", null);
      if (fromMonth) q = q.gte("month_key", fromMonth);
      if (toMonth) q = q.lte("month_key", toMonth);
      return q.order("id").range(from, to);
    }, "Loading expenses failed");

    const planned = new Map<string, { name: string; ids: string[] }>();
    const unmatched = new Map<string, number>();
    for (const r of rows) {
      const target = byLower.get(String(r.category).toLowerCase());
      if (!target) {
        const key = String(r.category);
        unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
        continue;
      }
      const cur = planned.get(target.id) ?? { name: target.name, ids: [] };
      cur.ids.push(r.id as string);
      planned.set(target.id, cur);
    }

    if (apply) {
      for (const [categoryId, { name, ids }] of planned) {
        // Chunk the id list so the request stays well under URL limits.
        for (let i = 0; i < ids.length; i += 100) {
          const chunk = ids.slice(i, i + 100);
          const { error: upErr } = await supabase
            .from("expenses")
            .update({ category_id: categoryId, category: name })
            .eq("user_id", userId)
            .in("id", chunk);
          check(upErr, `Normalizing to ${name} failed`);
        }
      }
    }

    return json({
      applied: !!apply,
      scanned: rows.length,
      changes: [...planned.entries()].map(([categoryId, v]) => ({
        categoryId,
        category: v.name,
        expenses: v.ids.length,
      })),
      unmatchedTexts: [...unmatched.entries()].map(([text, count]) => ({ text, count })),
    });
  },
);

// ----------------------------------------------------------------- accounts

tool(
  "list_accounts",
  "List wallet accounts: the currencies each holds, its balance per currency, its groups, and the total converted to the base display currency at the user's exchange rates.",
  {},
  async () => {
    const userId = await ensureUserId();
    const [accRes, balRes, memberRes, settings] = await Promise.all([
      supabase
        .from("accounts")
        .select("id, name, account_type, currency, currencies, current_balance, initial_balance, is_default, color, icon, sort_order")
        .eq("user_id", userId)
        .order("sort_order"),
      supabase
        .from("account_balances")
        .select("account_id, currency, current_balance, initial_balance")
        .eq("user_id", userId),
      supabase.from("account_group_members").select("group_id, account_id").eq("user_id", userId),
      loadSettings(userId),
    ]);
    check(accRes.error, "Loading accounts failed");
    check(balRes.error, "Loading account balances failed");
    check(memberRes.error, "Loading account groups failed");

    const byAccount = new Map<string, { balances: MoneyByCurrency; initial: MoneyByCurrency }>();
    for (const b of balRes.data ?? []) {
      if (!isCurrencyCode(b.currency)) continue;
      const cur = byAccount.get(b.account_id as string) ?? { balances: {}, initial: {} };
      cur.balances[b.currency] = Number(b.current_balance);
      cur.initial[b.currency] = Number(b.initial_balance);
      byAccount.set(b.account_id as string, cur);
    }
    const groupsOf = new Map<string, string[]>();
    for (const m of memberRes.data ?? []) {
      const list = groupsOf.get(m.account_id as string) ?? [];
      list.push(m.group_id as string);
      groupsOf.set(m.account_id as string, list);
    }

    return json({
      baseCurrency: settings.baseCurrency,
      accounts: (accRes.data ?? []).map((a) => {
        const primary: CurrencyCode = isCurrencyCode(a.currency) ? a.currency : "USD";
        const own = byAccount.get(a.id as string);
        // No balance rows yet: the app reads the legacy scalar under the primary.
        const balances = own?.balances ?? { [primary]: Number(a.current_balance ?? 0) };
        const initial = own?.initial ?? { [primary]: Number(a.initial_balance ?? 0) };
        return {
          id: a.id,
          name: a.name,
          accountType: a.account_type,
          primaryCurrency: primary,
          currencies: a.currencies ?? [primary],
          balances, // native amount per currency
          initialBalances: initial,
          baseBalance: sumToBase(settings, balances), // everything in baseCurrency
          isDefault: !!a.is_default,
          color: a.color ?? undefined,
          icon: a.icon ?? undefined,
          sortOrder: a.sort_order ?? 0,
          groupIds: groupsOf.get(a.id as string) ?? [],
        };
      }),
    });
  },
);

tool(
  "get_account_month_snapshot",
  "What every account was worth at the end of a month, and what moved in it: inflow is deposits, outflow is expenses net of refunds. Transfers, exchanges and allocations are not counted as either. Exact, rewound from the ledger.",
  { monthKey: monthKeySchema },
  async ({ monthKey }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const [accRes, balRes] = await Promise.all([
      supabase.from("accounts").select("id, name").eq("user_id", userId).order("sort_order"),
      supabase
        .from("account_balances")
        .select("account_id, currency, current_balance")
        .eq("user_id", userId),
    ]);
    check(accRes.error, "Loading accounts failed");
    check(balRes.error, "Loading account balances failed");
    const txs = await allRows(
      (from, to) =>
        supabase
          .from("account_transactions")
          .select("from_account_id, to_account_id, amount, currency, to_amount, to_currency, transaction_type, created_at")
          .eq("user_id", userId)
          .order("created_at", { ascending: false })
          .order("id")
          .range(from, to),
      "Loading transactions failed",
    );

    const snap: Record<
      string,
      { name: string; balances: MoneyByCurrency; inflow: MoneyByCurrency; outflow: MoneyByCurrency }
    > = {};
    for (const a of accRes.data ?? []) {
      snap[a.id as string] = { name: a.name as string, balances: {}, inflow: {}, outflow: {} };
    }
    for (const b of balRes.data ?? []) {
      const s = snap[b.account_id as string];
      if (s && isCurrencyCode(b.currency)) s.balances[b.currency] = Number(b.current_balance);
    }
    for (const t of txs) {
      const txMonth = String(t.created_at ?? "").slice(0, 7);
      if (!txMonth) continue;
      const src: CurrencyCode = isCurrencyCode(t.currency) ? t.currency : "USD";
      const dst: CurrencyCode = isCurrencyCode(t.to_currency) ? t.to_currency : src;
      const amount = Number(t.amount);
      const inbound = Number(t.to_amount ?? t.amount);
      const to = t.to_account_id ? snap[t.to_account_id] : undefined;
      const fromAcct = t.from_account_id ? snap[t.from_account_id] : undefined;
      if (txMonth > m) {
        if (to) to.balances = addMoney(to.balances, dst, -inbound);
        if (fromAcct) fromAcct.balances = addMoney(fromAcct.balances, src, amount);
      } else if (txMonth === m) {
        if (t.transaction_type === "deposit") {
          if (to) to.inflow = addMoney(to.inflow, dst, inbound);
        } else if (t.transaction_type === "expense") {
          if (fromAcct) fromAcct.outflow = addMoney(fromAcct.outflow, src, amount);
          if (to) to.outflow = addMoney(to.outflow, dst, -inbound);
        }
      }
    }
    return json({ monthKey: m, accounts: snap });
  },
);

tool(
  "get_currency_settings",
  "Get the base display currency and the default exchange rates (units of each currency per 1 USD; a currency with no saved rate uses the app's default). Per-transaction rate overrides are snapshotted on the transactions themselves.",
  {},
  async () => {
    const userId = await ensureUserId();
    const [settings, rateRes] = await Promise.all([
      loadSettings(userId),
      supabase.from("exchange_rates").select("currency, rate, updated_at").eq("user_id", userId),
    ]);
    check(rateRes.error, "Loading exchange rates failed");
    const saved = new Map((rateRes.data ?? []).map((r) => [r.currency as string, r]));
    return json({
      baseCurrency: settings.baseCurrency,
      rates: (Object.keys(DEFAULT_RATES) as Array<keyof typeof DEFAULT_RATES>).map((currency) => ({
        currency,
        ratePerUsd: settings.rates[currency],
        isAppDefault: !saved.has(currency),
        updatedAt: saved.get(currency)?.updated_at ?? undefined,
      })),
    });
  },
);

tool(
  "set_exchange_rate",
  "Set a default exchange rate in Settings: units of the currency per 1 USD. Past records keep the rate they were saved with.",
  { currency: z.enum(["AED", "LBP"]), rate: z.number().positive() },
  async ({ currency, rate }) => {
    const userId = await ensureUserId();
    const { error } = await supabase.from("exchange_rates").upsert({
      user_id: userId,
      currency,
      rate,
      updated_at: new Date().toISOString(),
    });
    check(error, "Saving exchange rate failed");
    return json({ currency, ratePerUsd: rate });
  },
);

tool(
  "set_base_currency",
  "Set the base currency that budgets, expenses, plans and the forecast display in. Stored amounts are NOT converted, so existing planning figures keep their numbers: this is rarely what you want on an account with history.",
  { currency: currencySchema },
  async ({ currency }) => {
    const userId = await ensureUserId();
    const { error } = await supabase.from("user_settings").upsert({
      user_id: userId,
      base_currency: currency,
      updated_at: new Date().toISOString(),
    });
    check(error, "Saving base currency failed");
    return json({ baseCurrency: currency });
  },
);

tool(
  "get_forecast_opening_balance",
  "Get the forecast's manual opening balance (user_settings.forecast_opening_balance). This is the number the forecast builds from at January of its base year; each later year's opening carries the previous year's net forward from it. null = never saved to the cloud (a device may still hold an old local value).",
  {},
  async () => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("user_settings")
      .select("forecast_opening_balance")
      .eq("user_id", userId)
      .maybeSingle();
    check(error, "Loading settings failed");
    const v = data?.forecast_opening_balance;
    return json({
      openingBalance: v === null || v === undefined ? null : Number(v),
    });
  },
);

tool(
  "set_forecast_opening_balance",
  "Set the forecast's manual opening balance. Applies at January of the forecast's base year and rolls through every later year; all devices see it.",
  { value: z.number() },
  async ({ value }) => {
    const userId = await ensureUserId();
    const { error } = await supabase.from("user_settings").upsert({
      user_id: userId,
      forecast_opening_balance: money(value),
      updated_at: new Date().toISOString(),
    });
    check(error, "Saving opening balance failed");
    return json({ openingBalance: money(value) });
  },
);

tool(
  "create_account",
  "Create a wallet account. It can hold several currencies, each with its own opening balance.",
  {
    name: z.string().min(1),
    accountType: accountTypeSchema,
    currency: currencySchema.optional().describe("Primary currency (default input). Defaults to the base currency."),
    currencies: z.array(currencySchema).optional().describe("Currencies it holds. Defaults to just the primary."),
    initialBalances: z
      .record(currencySchema, z.number())
      .optional()
      .describe('Opening balance per currency, e.g. {"USD": 100, "AED": 500}'),
    initialBalance: z.number().optional().describe("Shorthand: opening balance of the primary currency"),
    isDefault: z.boolean().optional().describe("Default account for overdraft coverage"),
    color: z.string().optional(),
    icon: z.string().optional(),
    sortOrder: z.number().int().optional().describe("Display order. Defaults to last."),
  },
  async (b) => {
    const userId = await ensureUserId();
    const { baseCurrency } = await loadSettings(userId);
    const primary = b.currency ?? baseCurrency;
    const opening: MoneyByCurrency = { ...(b.initialBalances ?? {}) };
    if (b.initialBalance !== undefined) opening[primary] = b.initialBalance;
    const currencies = [
      ...new Set<CurrencyCode>([
        primary,
        ...(b.currencies ?? []),
        ...(Object.keys(opening) as CurrencyCode[]),
      ]),
    ];
    if (b.currencies && !b.currencies.includes(primary)) {
      throw new Error(`currencies must include the primary currency ${primary}`);
    }
    let sortOrder = b.sortOrder;
    if (sortOrder === undefined) {
      const { data, error } = await supabase
        .from("accounts")
        .select("sort_order")
        .eq("user_id", userId)
        .order("sort_order", { ascending: false })
        .limit(1);
      check(error, "Loading accounts failed");
      sortOrder = data?.length ? Number(data[0].sort_order) + 1 : 0;
    }
    const id = newId();
    const primaryOpening = money(opening[primary] ?? 0);
    const { error } = await supabase.from("accounts").insert({
      id,
      user_id: userId,
      name: b.name,
      account_type: b.accountType,
      currency: primary,
      currencies,
      // Legacy scalar columns, frozen since the wallet migration; keep them
      // mirroring the primary currency for older readers.
      initial_balance: primaryOpening,
      current_balance: primaryOpening,
      is_default: b.isDefault ?? false,
      color: b.color ?? null,
      icon: b.icon ?? null,
      sort_order: sortOrder,
    });
    check(error, "Creating account failed");
    // These rows are the real balances: without them the opening is lost.
    const { error: balErr } = await supabase.from("account_balances").insert(
      currencies.map((code) => ({
        account_id: id,
        currency: code,
        user_id: userId,
        initial_balance: money(opening[code] ?? 0),
        current_balance: money(opening[code] ?? 0),
      })),
    );
    check(balErr, "Creating account balances failed");
    return json({
      id,
      name: b.name,
      accountType: b.accountType,
      primaryCurrency: primary,
      currencies,
      balances: Object.fromEntries(currencies.map((c) => [c, money(opening[c] ?? 0)])),
      sortOrder,
    });
  },
);

tool(
  "update_account",
  "Edit an account: name, type, primary currency, held currencies, default flag, color, icon, order. Balances only change through transactions. A currency with money in it can't be dropped.",
  {
    accountId: z.string().uuid(),
    name: z.string().min(1).optional(),
    accountType: accountTypeSchema.optional(),
    currency: currencySchema.optional().describe("New primary currency; must be one it holds"),
    currencies: z.array(currencySchema).min(1).optional(),
    isDefault: z.boolean().optional(),
    color: z.string().nullable().optional(),
    icon: z.string().nullable().optional(),
    sortOrder: z.number().int().optional(),
  },
  async ({ accountId, ...u }) => {
    const userId = await ensureUserId();
    const wallet = await loadWallet(userId, accountId);
    const nextCurrencies = u.currencies ?? wallet.currencies;
    const nextPrimary = u.currency ?? wallet.currency;
    if (!nextCurrencies.includes(nextPrimary)) {
      throw new Error(`Primary currency ${nextPrimary} must be one of ${nextCurrencies.join(", ")}`);
    }
    for (const code of Object.keys(wallet.balances) as CurrencyCode[]) {
      if (!nextCurrencies.includes(code) && (wallet.balances[code] ?? 0) !== 0) {
        throw new Error(
          `${wallet.name} still has ${code} ${wallet.balances[code]}. Move it out before dropping ${code}.`,
        );
      }
    }
    const patch: Record<string, unknown> = {};
    if (u.name !== undefined) patch.name = u.name;
    if (u.accountType !== undefined) patch.account_type = u.accountType;
    if (u.currency !== undefined) patch.currency = u.currency;
    if (u.currencies !== undefined) patch.currencies = [...new Set(u.currencies)];
    if (u.isDefault !== undefined) patch.is_default = u.isDefault;
    if (u.color !== undefined) patch.color = u.color;
    if (u.icon !== undefined) patch.icon = u.icon;
    if (u.sortOrder !== undefined) patch.sort_order = u.sortOrder;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error } = await supabase
      .from("accounts")
      .update(patch)
      .eq("id", accountId)
      .eq("user_id", userId);
    check(error, "Updating account failed");
    return json({ updated: accountId });
  },
);

tool(
  "set_default_account",
  "Make this the default account. The database unsets the previous one.",
  { accountId: z.string().uuid() },
  async ({ accountId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("accounts")
      .update({ is_default: true }, { count: "exact" })
      .eq("id", accountId)
      .eq("user_id", userId);
    check(error, "Setting default account failed");
    if (!count) throw new Error("Account not found");
    return json({ defaultAccount: accountId });
  },
);

tool(
  "delete_account",
  "Delete an account and its balances. Its allocations are refunded first, as in the app. Its past transactions stay in history without the account, and its expenses and plans are kept but detached. Dry-run by default; pass apply: true to do it.",
  { accountId: z.string().uuid(), apply: z.boolean().optional() },
  async ({ accountId, apply }) => {
    const userId = await ensureUserId();
    const wallet = await loadWallet(userId, accountId);
    const { data: allocs, error: allocErr } = await supabase
      .from("budget_allocations")
      .select("month_key, amount")
      .eq("user_id", userId)
      .eq("account_id", accountId);
    check(allocErr, "Loading allocations failed");
    const preview = {
      accountId,
      name: wallet.name,
      balances: wallet.balances,
      allocationsToRefund: (allocs ?? []).map((a) => ({
        monthKey: a.month_key,
        amount: Number(a.amount),
      })),
    };
    if (!apply) return json({ applied: false, ...preview });

    const { baseCurrency } = await loadSettings(userId);
    for (const a of allocs ?? []) {
      await removeAllocation(userId, baseCurrency, accountId, a.month_key as string);
    }
    const { error } = await supabase
      .from("accounts")
      .delete()
      .eq("id", accountId)
      .eq("user_id", userId);
    check(error, "Deleting account failed");
    return json({ applied: true, ...preview });
  },
);

// ----------------------------------------------------------- account groups

tool(
  "list_account_groups",
  'List account groups ("mother accounts") and the accounts in each. An account can be in several groups.',
  {},
  async () => {
    const userId = await ensureUserId();
    const [groupRes, memberRes] = await Promise.all([
      supabase.from("account_groups").select("*").eq("user_id", userId).order("sort_order"),
      supabase.from("account_group_members").select("group_id, account_id").eq("user_id", userId),
    ]);
    check(groupRes.error, "Loading account groups failed");
    check(memberRes.error, "Loading group members failed");
    return json({
      groups: (groupRes.data ?? []).map((g) => ({
        id: g.id,
        name: g.name,
        color: g.color ?? undefined,
        icon: g.icon ?? undefined,
        sortOrder: g.sort_order ?? 0,
        accountIds: (memberRes.data ?? [])
          .filter((m) => m.group_id === g.id)
          .map((m) => m.account_id),
      })),
    });
  },
);

tool(
  "create_account_group",
  "Create an account group.",
  {
    name: z.string().min(1),
    color: z.string().optional(),
    icon: z.string().optional(),
    sortOrder: z.number().int().optional().describe("Display order. Defaults to last."),
  },
  async (b) => {
    const userId = await ensureUserId();
    let sortOrder = b.sortOrder;
    if (sortOrder === undefined) {
      const { data, error } = await supabase
        .from("account_groups")
        .select("sort_order")
        .eq("user_id", userId)
        .order("sort_order", { ascending: false })
        .limit(1);
      check(error, "Loading account groups failed");
      sortOrder = data?.length ? Number(data[0].sort_order) + 1 : 0;
    }
    const id = newId();
    const { error } = await supabase.from("account_groups").insert({
      id,
      user_id: userId,
      name: b.name,
      color: b.color ?? null,
      icon: b.icon ?? null,
      sort_order: sortOrder,
    });
    check(error, "Creating account group failed");
    return json({ id, ...b, sortOrder });
  },
);

tool(
  "update_account_group",
  "Edit an account group's name, color, icon or order.",
  {
    groupId: z.string().uuid(),
    name: z.string().min(1).optional(),
    color: z.string().nullable().optional(),
    icon: z.string().nullable().optional(),
    sortOrder: z.number().int().optional(),
  },
  async ({ groupId, ...u }) => {
    const userId = await ensureUserId();
    const patch: Record<string, unknown> = {};
    if (u.name !== undefined) patch.name = u.name;
    if (u.color !== undefined) patch.color = u.color;
    if (u.icon !== undefined) patch.icon = u.icon;
    if (u.sortOrder !== undefined) patch.sort_order = u.sortOrder;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error, count } = await supabase
      .from("account_groups")
      .update(patch, { count: "exact" })
      .eq("id", groupId)
      .eq("user_id", userId);
    check(error, "Updating account group failed");
    if (!count) throw new Error("Account group not found");
    return json({ updated: groupId });
  },
);

tool(
  "delete_account_group",
  "Delete an account group. Its accounts are not touched; only their membership goes.",
  { groupId: z.string().uuid() },
  async ({ groupId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("account_groups")
      .delete({ count: "exact" })
      .eq("id", groupId)
      .eq("user_id", userId);
    check(error, "Deleting account group failed");
    if (!count) throw new Error("Account group not found");
    return json({ deleted: groupId });
  },
);

tool(
  "set_account_groups",
  "Replace the full set of groups an account belongs to. An empty list removes it from all of them.",
  { accountId: z.string().uuid(), groupIds: z.array(z.string().uuid()) },
  async ({ accountId, groupIds }) => {
    const userId = await ensureUserId();
    await loadWallet(userId, accountId);
    const { error: delErr } = await supabase
      .from("account_group_members")
      .delete()
      .eq("user_id", userId)
      .eq("account_id", accountId);
    check(delErr, "Clearing group membership failed");
    const unique = [...new Set(groupIds)];
    if (unique.length) {
      const { error } = await supabase.from("account_group_members").insert(
        unique.map((groupId) => ({ user_id: userId, group_id: groupId, account_id: accountId })),
      );
      check(error, "Saving group membership failed");
    }
    return json({ accountId, groupIds: unique });
  },
);

// ------------------------------------------------------------- transactions

tool(
  "deposit",
  "Deposit money into an account. This is the app's income event. Amount is in `currency`, which defaults to the account's primary currency.",
  {
    accountId: z.string().uuid(),
    amount: z.number().positive(),
    currency: currencySchema.optional().describe("Currency of the amount. Must be one the account holds."),
    exchangeRate: exchangeRateSchema,
    note: z.string().optional(),
    inForecast: z
      .boolean()
      .optional()
      .describe(
        "Mark 'Show in Forecast': the income also appears on the Forecast page as an inflow in the month it's recorded. Off unless set.",
      ),
  },
  async ({ accountId, amount, currency, exchangeRate, note, inForecast }) => {
    const userId = await ensureUserId();
    const [settings, wallet] = await Promise.all([
      loadSettings(userId),
      loadWallet(userId, accountId),
    ]);
    const depositCurrency = currency ?? wallet.currency;
    requireHeld(wallet, depositCurrency);
    // Snapshot the base value at entry, so later rate edits never rewrite history.
    const { baseAmount, rate } = baseSnapshot(settings, amount, depositCurrency, exchangeRate);
    const txId = await insertTx(userId, {
      toAccountId: accountId,
      amount,
      type: "deposit",
      note: note ?? null,
      inForecast,
      currency: depositCurrency,
      baseAmount,
      exchangeRate: rate,
    });
    return json({
      transactionId: txId,
      amount: money(amount),
      currency: depositCurrency,
      baseAmount: money(baseAmount),
    });
  },
);

tool(
  "transfer",
  "Transfer money between two accounts, or between two currencies of the same wallet (same account with different currency and toCurrency). `currency` defaults to the source's primary. `toCurrency` defaults to the source currency when the destination holds it, else the destination's primary. A cross-currency move converts at toAmount, else exchangeRate, else the Settings rate. Refused when the source can't cover it, unless allowNegative is set.",
  {
    fromAccountId: z.string().uuid(),
    toAccountId: z.string().uuid(),
    amount: z.number().positive().describe("Amount leaving, in `currency`"),
    currency: currencySchema.optional().describe("Currency the amount leaves in"),
    toAmount: z
      .number()
      .positive()
      .optional()
      .describe("Amount arriving on the destination side (cross-currency moves)"),
    toCurrency: currencySchema.optional().describe("Currency the money arrives in"),
    exchangeRate: z
      .number()
      .positive()
      .optional()
      .describe("Rate used for this transaction: toCurrency units per 1 source unit"),
    note: z.string().optional(),
    allowNegative: allowNegativeSchema,
  },
  async ({ fromAccountId, toAccountId, amount, currency, toAmount, toCurrency, exchangeRate, note, allowNegative }) => {
    const userId = await ensureUserId();
    const [settings, source, dest] = await Promise.all([
      loadSettings(userId),
      loadWallet(userId, fromAccountId),
      loadWallet(userId, toAccountId),
    ]);
    const src = currency ?? source.currency;
    const dst =
      toCurrency ??
      (fromAccountId === toAccountId
        ? src
        : dest.currencies.includes(src)
          ? src
          : dest.currency);
    const crossCurrency = src !== dst;
    if (fromAccountId === toAccountId && !crossCurrency) {
      throw new Error("Cannot transfer to the same account (same-account moves must change currency)");
    }
    requireHeld(source, src);
    requireHeld(dest, dst);
    requireFunds(source, src, amount, allowNegative);

    const destination = crossCurrency
      ? money(toAmount ?? amount * (exchangeRate ?? rateBetween(settings, src, dst)))
      : undefined;
    if (crossCurrency && !(destination! > 0)) {
      throw new Error(`${src} ${amount} rounds to nothing in ${dst}`);
    }
    // The rate the exchange actually applied: destination per 1 source.
    const rate =
      crossCurrency && amount > 0 ? Math.round((destination! / amount) * 1e8) / 1e8 : undefined;
    const txId = await insertTx(userId, {
      fromAccountId,
      toAccountId,
      amount,
      type: "transfer",
      note: note ?? null,
      currency: src,
      toCurrency: crossCurrency ? dst : undefined,
      toAmount: destination,
      baseAmount: convert(settings, amount, src, settings.baseCurrency),
      exchangeRate: rate,
    });
    return json({
      transactionId: txId,
      sent: { amount: money(amount), currency: src },
      received: { amount: destination ?? money(amount), currency: dst },
      exchangeRate: rate,
    });
  },
);

tool(
  "list_transactions",
  "List account transactions (deposits, transfers, expenses, allocations, contributions), newest first.",
  {
    accountId: z.string().uuid().optional(),
    type: z
      .enum([
        "transfer",
        "budget_allocation",
        "savings_contribution",
        "overdraft_coverage",
        "deposit",
        "expense",
      ])
      .optional(),
    monthKey: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional()
      .describe('Only this month, "YYYY-MM". Omit for all history.'),
    limit: z.number().int().positive().max(10000).optional().describe("Default 200"),
  },
  async ({ accountId, type, monthKey, limit }) => {
    const userId = await ensureUserId();
    const max = limit ?? 200;
    const rows = await allRows((from, to) => {
      let q = supabase.from("account_transactions").select("*").eq("user_id", userId);
      if (accountId) q = q.or(`from_account_id.eq.${accountId},to_account_id.eq.${accountId}`);
      if (type) q = q.eq("transaction_type", type);
      // Deposits and transfers carry no month_key; match them by created_at so a
      // month filter actually returns the month's income.
      if (monthKey) {
        q = q.or(
          `month_key.eq.${monthKey},and(month_key.is.null,created_at.gte.${monthKey}-01,created_at.lt.${nextMonthStart(monthKey)})`,
        );
      }
      return q.order("created_at", { ascending: false }).order("id").range(from, to);
    }, "Loading transactions failed");
    return json({ transactions: rows.slice(0, max).map(transactionJson) });
  },
);

tool(
  "undo_transaction",
  "Undo a deposit or transfer (the only transaction types the app allows deleting). Balances are reversed automatically.",
  { transactionId: z.string().uuid() },
  async ({ transactionId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("account_transactions")
      .delete({ count: "exact" })
      .eq("id", transactionId)
      .eq("user_id", userId)
      .in("transaction_type", ["deposit", "transfer"]);
    check(error, "Undoing transaction failed");
    if (!count) throw new Error("Transaction not found or not undoable (only deposits/transfers)");
    return json({ undone: transactionId });
  },
);

// -------------------------------------------------------------- allocations

tool(
  "list_budget_allocations",
  "List budget allocations (base currency): money moved from accounts into a month's budget. Filter by month, by account, or neither for all.",
  {
    monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    accountId: z.string().uuid().optional(),
  },
  async ({ monthKey, accountId }) => {
    const userId = await ensureUserId();
    let q = supabase.from("budget_allocations").select("*").eq("user_id", userId);
    if (monthKey) q = q.eq("month_key", monthKey);
    if (accountId) q = q.eq("account_id", accountId);
    const { data, error } = await q.order("month_key");
    check(error, "Loading allocations failed");
    return json({
      allocations: (data ?? []).map((a) => ({
        id: a.id,
        accountId: a.account_id,
        monthKey: a.month_key,
        amount: Number(a.amount),
      })),
    });
  },
);

tool(
  "allocate_to_budget",
  "Move money from an account into a month's budget envelope (deducts the account's `currency` balance, records the allocation in base). Adds to any existing allocation for that account and month.",
  {
    monthKey: monthKeySchema,
    accountId: z.string().uuid(),
    amount: z.number().positive().describe("Amount in `currency`"),
    currency: currencySchema.optional().describe("Balance it leaves. Defaults to the account's primary."),
    exchangeRate: exchangeRateSchema,
    allowNegative: allowNegativeSchema,
  },
  async ({ monthKey, accountId, amount, currency, exchangeRate, allowNegative }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const [settings, wallet] = await Promise.all([
      loadSettings(userId),
      loadWallet(userId, accountId),
    ]);
    const allocCurrency = currency ?? wallet.currency;
    requireHeld(wallet, allocCurrency);
    requireFunds(wallet, allocCurrency, amount, allowNegative);
    const { baseAmount, rate } = baseSnapshot(settings, amount, allocCurrency, exchangeRate);
    const base = money(baseAmount);

    const { data: existing, error: exErr } = await supabase
      .from("budget_allocations")
      .select("id, amount")
      .eq("user_id", userId)
      .eq("account_id", accountId)
      .eq("month_key", m)
      .maybeSingle();
    check(exErr, "Loading allocation failed");

    // Allocation row first, balance-mutating transaction second (same
    // ordering fix the app received).
    if (existing) {
      const { error } = await supabase
        .from("budget_allocations")
        .update({ amount: money(Number(existing.amount) + base) })
        .eq("id", existing.id)
        .eq("user_id", userId);
      check(error, "Updating allocation failed");
    } else {
      const { error } = await supabase.from("budget_allocations").insert({
        id: newId(),
        user_id: userId,
        account_id: accountId,
        month_key: m,
        amount: base,
      });
      check(error, "Creating allocation failed");
    }
    await insertTx(userId, {
      fromAccountId: accountId,
      amount,
      currency: allocCurrency,
      baseAmount: base,
      exchangeRate: rate,
      type: "budget_allocation",
      monthKey: m,
      note: existing ? "Allocation increased" : null,
    });
    return json({
      monthKey: m,
      accountId,
      allocated: base,
      paid: { amount: money(amount), currency: allocCurrency },
    });
  },
);

tool(
  "update_budget_allocation",
  "Set an existing allocation to a new total, in base. An increase deducts the difference from the account's `currency` balance at the Settings rate. A decrease refunds per currency from what was actually taken, whatever the rates are now.",
  {
    monthKey: monthKeySchema,
    accountId: z.string().uuid(),
    amount: z.number().positive().describe("New allocation total, in base. Use remove_budget_allocation to clear it."),
    currency: currencySchema.optional().describe("Balance an increase leaves. Defaults to the account's primary."),
    allowNegative: allowNegativeSchema,
  },
  async ({ monthKey, accountId, amount, currency, allowNegative }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const [settings, wallet] = await Promise.all([
      loadSettings(userId),
      loadWallet(userId, accountId),
    ]);
    const { data: existing, error: exErr } = await supabase
      .from("budget_allocations")
      .select("amount")
      .eq("user_id", userId)
      .eq("account_id", accountId)
      .eq("month_key", m)
      .maybeSingle();
    check(exErr, "Loading allocation failed");
    if (!existing) throw new Error(`No allocation from ${wallet.name} in ${m}. Use allocate_to_budget.`);

    const current = Number(existing.amount);
    const next = money(amount);
    const diff = money(next - current);
    let nativeIncrease: number | undefined;
    const increaseCurrency = currency ?? wallet.currency;
    if (diff > 0) {
      requireHeld(wallet, increaseCurrency);
      nativeIncrease = convert(settings, diff, settings.baseCurrency, increaseCurrency);
      requireFunds(wallet, increaseCurrency, nativeIncrease, allowNegative);
    }
    // Read the ledger before writing, so the refund shares are of what was taken.
    const net = diff < 0 ? await netAllocatedByCurrency(userId, accountId, m) : {};

    const { error } = await supabase
      .from("budget_allocations")
      .update({ amount: next })
      .eq("user_id", userId)
      .eq("account_id", accountId)
      .eq("month_key", m);
    check(error, "Updating allocation failed");

    if (diff > 0) {
      await insertTx(userId, {
        fromAccountId: accountId,
        amount: nativeIncrease!,
        currency: increaseCurrency,
        baseAmount: diff,
        type: "budget_allocation",
        monthKey: m,
        note: "Allocation increased",
      });
    } else if (diff < 0) {
      const refunds = refundsForDecrease(settings.baseCurrency, net, -diff, current);
      for (const refund of refunds) {
        await insertTx(userId, {
          toAccountId: accountId,
          amount: refund.amount,
          currency: refund.currency,
          baseAmount: refunds.length === 1 ? -diff : undefined,
          type: "budget_allocation",
          monthKey: m,
          note: "Allocation decreased",
        });
      }
    }
    return json({ monthKey: m, accountId, allocated: next, change: diff });
  },
);

tool(
  "remove_budget_allocation",
  "Remove an allocation and refund exactly what it took from the account, per currency.",
  { monthKey: monthKeySchema, accountId: z.string().uuid() },
  async ({ monthKey, accountId }) => {
    const userId = await ensureUserId();
    const m = mk(monthKey);
    const { baseCurrency } = await loadSettings(userId);
    const removed = await removeAllocation(userId, baseCurrency, accountId, m);
    if (removed === null) throw new Error(`No allocation from this account in ${m}`);
    return json({ monthKey: m, accountId, refundedBase: removed });
  },
);

// ------------------------------------------------------------------ savings

tool(
  "list_savings_goals",
  "List savings goals with target, progress, and completion state.",
  {},
  async () => {
    const userId = await ensureUserId();
    const { data, error } = await supabase
      .from("savings_goals")
      .select("*")
      .eq("user_id", userId)
      .order("created_at");
    check(error, "Loading savings goals failed");
    return json({ goals: (data ?? []).map(goalJson) });
  },
);

tool(
  "create_savings_goal",
  "Create a savings goal (base currency).",
  {
    name: z.string().min(1),
    targetAmount: z.number().positive(),
    deadline: dateSchema.optional(),
    color: z.string().optional(),
    imageUrl: z.string().optional().describe("From upload_savings_goal_image, or any image URL"),
  },
  async (b) => {
    const userId = await ensureUserId();
    const id = newId();
    const { error } = await supabase.from("savings_goals").insert({
      id,
      user_id: userId,
      name: b.name,
      target_amount: money(b.targetAmount),
      deadline: b.deadline ?? null,
      color: b.color ?? null,
      image_url: b.imageUrl ?? null,
    });
    check(error, "Creating savings goal failed");
    return json({ id, ...b });
  },
);

tool(
  "update_savings_goal",
  "Edit a savings goal's name, target, deadline, color or image. Progress only changes through contributions.",
  {
    goalId: z.string().uuid(),
    name: z.string().min(1).optional(),
    targetAmount: z.number().positive().optional(),
    deadline: dateSchema.nullable().optional(),
    color: z.string().nullable().optional(),
    imageUrl: z.string().nullable().optional(),
  },
  async ({ goalId, ...u }) => {
    const userId = await ensureUserId();
    const patch: Record<string, unknown> = {};
    if (u.name !== undefined) patch.name = u.name;
    if (u.targetAmount !== undefined) patch.target_amount = money(u.targetAmount);
    if (u.deadline !== undefined) patch.deadline = u.deadline;
    if (u.color !== undefined) patch.color = u.color;
    if (u.imageUrl !== undefined) patch.image_url = u.imageUrl;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error, count } = await supabase
      .from("savings_goals")
      .update(patch, { count: "exact" })
      .eq("id", goalId)
      .eq("user_id", userId);
    check(error, "Updating savings goal failed");
    if (!count) throw new Error("Savings goal not found");
    return json({ updated: goalId });
  },
);

tool(
  "delete_savings_goal",
  "Delete a savings goal and its contribution records. As in the app, money already contributed does NOT return to the accounts.",
  { goalId: z.string().uuid() },
  async ({ goalId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("savings_goals")
      .delete({ count: "exact" })
      .eq("id", goalId)
      .eq("user_id", userId);
    check(error, "Deleting savings goal failed");
    if (!count) throw new Error("Savings goal not found");
    return json({ deleted: goalId });
  },
);

tool(
  "contribute_to_goal",
  "Contribute money from an account to a savings goal (deducts the account's `currency` balance, advances the goal by the base value, flips completion when the target is reached).",
  {
    goalId: z.string().uuid(),
    accountId: z.string().uuid(),
    amount: z.number().positive().describe("Amount in `currency`"),
    currency: currencySchema.optional().describe("Balance it leaves. Defaults to the account's primary."),
    exchangeRate: exchangeRateSchema,
    note: z.string().optional(),
    allowNegative: allowNegativeSchema,
  },
  async ({ goalId, accountId, amount, currency, exchangeRate, note, allowNegative }) => {
    const userId = await ensureUserId();
    const [settings, wallet] = await Promise.all([
      loadSettings(userId),
      loadWallet(userId, accountId),
    ]);
    const payCurrency = currency ?? wallet.currency;
    requireHeld(wallet, payCurrency);
    requireFunds(wallet, payCurrency, amount, allowNegative);
    const { baseAmount, rate } = baseSnapshot(settings, amount, payCurrency, exchangeRate);
    const base = money(baseAmount);

    // The app's order: transaction (trigger deducts the balance), then the
    // contribution in base (trigger advances the goal).
    await insertTx(userId, {
      fromAccountId: accountId,
      amount,
      currency: payCurrency,
      baseAmount: base,
      exchangeRate: rate,
      type: "savings_contribution",
      savingsGoalId: goalId,
      note: note ?? null,
    });
    const { error } = await supabase.from("savings_contributions").insert({
      id: newId(),
      user_id: userId,
      savings_goal_id: goalId,
      account_id: accountId,
      amount: base,
      note: note ?? null,
    });
    check(error, "Recording contribution failed");
    return json({
      goalId,
      contributed: base,
      paid: { amount: money(amount), currency: payCurrency },
    });
  },
);

tool(
  "list_savings_contributions",
  "List savings contributions (base currency), newest first. Pass goalId for one goal, or omit for all.",
  { goalId: z.string().uuid().optional() },
  async ({ goalId }) => {
    const userId = await ensureUserId();
    let q = supabase.from("savings_contributions").select("*").eq("user_id", userId);
    if (goalId) q = q.eq("savings_goal_id", goalId);
    const { data, error } = await q.order("created_at", { ascending: false });
    check(error, "Loading contributions failed");
    return json({
      contributions: (data ?? []).map((c) => ({
        id: c.id,
        savingsGoalId: c.savings_goal_id,
        accountId: c.account_id,
        amount: Number(c.amount),
        note: c.note ?? undefined,
        createdAt: c.created_at,
      })),
    });
  },
);

const GOAL_IMAGE_BUCKET = "savings-goal-images";
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

tool(
  "upload_savings_goal_image",
  "Upload a local image file (png, jpg, webp or gif) for a savings goal and return its public URL. Pass the URL to create_savings_goal or update_savings_goal. The file becomes publicly readable.",
  { filePath: z.string().min(1).describe("Absolute path of the image on this machine") },
  async ({ filePath }) => {
    const userId = await ensureUserId();
    const ext = extname(basename(filePath)).toLowerCase();
    const contentType = IMAGE_TYPES[ext];
    if (!contentType) throw new Error("Unsupported image type: use png, jpg, jpeg, webp or gif");
    const body = await readFile(filePath);
    const path = `${userId}/${newId()}${ext}`;
    const { error } = await supabase.storage
      .from(GOAL_IMAGE_BUCKET)
      .upload(path, body, { contentType });
    check(error, "Uploading image failed");
    const { data } = supabase.storage.from(GOAL_IMAGE_BUCKET).getPublicUrl(path);
    return json({ imageUrl: data.publicUrl });
  },
);

tool(
  "delete_savings_goal_image",
  "Delete an uploaded savings goal image by its public URL. Does not clear the goal's imageUrl.",
  { imageUrl: z.string().url() },
  async ({ imageUrl }) => {
    await ensureUserId();
    const parts = new URL(imageUrl).pathname.split(`/${GOAL_IMAGE_BUCKET}/`);
    if (parts.length < 2) throw new Error("Not a savings goal image URL");
    const { error } = await supabase.storage.from(GOAL_IMAGE_BUCKET).remove([parts[1]]);
    check(error, "Deleting image failed");
    return json({ deleted: imageUrl });
  },
);

// -------------------------------------------------------------- spreadsheet

tool(
  "list_spreadsheet_entries",
  "List the spreadsheet page's manually typed cells.",
  { monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() },
  async ({ monthKey }) => {
    const userId = await ensureUserId();
    let q = supabase.from("spreadsheet_entries").select("*").eq("user_id", userId);
    if (monthKey) q = q.eq("month_key", monthKey);
    const { data, error } = await q.order("month_key");
    check(error, "Loading spreadsheet entries failed");
    return json({
      entries: (data ?? []).map((e) => ({
        id: e.id,
        monthKey: e.month_key,
        columnKey: e.column_key,
        value: Number(e.value),
      })),
    });
  },
);

tool(
  "set_spreadsheet_entry",
  "Set one manually typed spreadsheet cell, by month and column key.",
  {
    monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    columnKey: z.string().min(1),
    value: z.number(),
  },
  async ({ monthKey, columnKey, value }) => {
    const userId = await ensureUserId();
    const { error } = await supabase.from("spreadsheet_entries").upsert(
      { user_id: userId, month_key: monthKey, column_key: columnKey, value },
      { onConflict: "user_id,month_key,column_key" },
    );
    check(error, "Saving spreadsheet entry failed");
    return json({ monthKey, columnKey, value });
  },
);

tool(
  "remove_spreadsheet_entry",
  "Remove one manually typed spreadsheet cell.",
  {
    monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    columnKey: z.string().min(1),
  },
  async ({ monthKey, columnKey }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("spreadsheet_entries")
      .delete({ count: "exact" })
      .eq("user_id", userId)
      .eq("month_key", monthKey)
      .eq("column_key", columnKey);
    check(error, "Removing spreadsheet entry failed");
    if (!count) throw new Error("Spreadsheet entry not found");
    return json({ removed: { monthKey, columnKey } });
  },
);

// ----------------------------------------------------------------- forecast

const forecastFlowJson = (r: Record<string, unknown>) => ({
  id: r.id,
  year: r.year,
  months: r.months ?? [],
  type: r.type,
  name: r.name ?? undefined,
  uncertain: !!r.uncertain,
  value: num(r.value),
  lowValue: num(r.low_value),
  highValue: num(r.high_value),
  isGhost: !!r.is_ghost,
  enabled: !!r.enabled,
  sortOrder: Number(r.sort_order ?? 0),
  // Computed (rule) flows: no stored amount, the months are totalled from real
  // records instead. rule.targetValue is the committed monthly plan number
  // that drives the forecast from the current month on.
  rule: r.rule_source
    ? {
        source: r.rule_source,
        accountIds: r.rule_account_ids ?? [],
        categoryIds: r.rule_category_ids ?? [],
        excludeLinked: r.rule_exclude_linked !== false,
        projection: r.rule_projection ?? "none",
        projectionWindow: Number(r.rule_projection_window ?? 3),
        fixedValue: num(r.rule_fixed_value),
        targetValue: num(r.rule_target_value),
      }
    : undefined,
});

const ruleShape = {
  ruleSource: z
    .enum(["expenses", "deposits", "plans", "picked"])
    .optional()
    .describe("Makes this a computed flow: total real records per month instead of typing an amount. 'picked' totals whichever expenses set_flow_members assigns to it."),
  ruleAccountIds: z.array(z.string().uuid()).optional().describe("Restrict the rule to these accounts (empty = all)"),
  ruleCategoryIds: z.array(z.string().uuid()).optional().describe("Restrict the rule to these categories (empty = all)"),
  ruleExcludeLinked: z.boolean().optional().describe("Skip records already marked on the forecast individually (default true)"),
  ruleProjection: z.enum(["none", "average", "median", "last", "fixed"]).optional(),
  ruleProjectionWindow: z.number().int().min(1).max(24).optional(),
  ruleFixedValue: z.number().optional(),
  ruleTargetValue: z
    .number()
    .optional()
    .describe("Committed monthly plan number: drives the forecast and graph from the current month on, with the real total shown beside it"),
};

type RuleFields = {
  ruleSource?: string;
  ruleAccountIds?: string[];
  ruleCategoryIds?: string[];
  ruleExcludeLinked?: boolean;
  ruleProjection?: string;
  ruleProjectionWindow?: number;
  ruleFixedValue?: number;
  ruleTargetValue?: number;
};

function ruleColumns(b: RuleFields): Record<string, unknown> {
  if (!b.ruleSource) return {};
  return {
    rule_source: b.ruleSource,
    rule_account_ids: b.ruleAccountIds ?? [],
    rule_category_ids: b.ruleCategoryIds ?? [],
    rule_exclude_linked: b.ruleExcludeLinked ?? true,
    rule_projection: b.ruleProjection ?? "none",
    rule_projection_window: b.ruleProjectionWindow ?? 3,
    rule_fixed_value: b.ruleFixedValue ?? null,
    rule_target_value: b.ruleTargetValue ?? null,
  };
}

const flowShape = {
  year: z.number().int(),
  months: z.array(z.number().int().min(1).max(12)).describe("Months 1-12 the flow occurs in"),
  type: z.enum(["in", "out"]),
  name: z.string().optional(),
  value: z.number().optional().describe("Certain amount (ignored for computed flows)"),
  uncertain: z.boolean().optional(),
  lowValue: z.number().optional(),
  highValue: z.number().optional(),
  isGhost: z.boolean().optional().describe("Hypothetical what-if flow"),
  enabled: z.boolean().optional().describe("Default on"),
  sortOrder: z.number().int().optional().describe("Display order. Defaults to last."),
  ...ruleShape,
};

type FlowInput = {
  year: number;
  months: number[];
  type: "in" | "out";
  name?: string;
  value?: number;
  uncertain?: boolean;
  lowValue?: number;
  highValue?: number;
  isGhost?: boolean;
  enabled?: boolean;
  sortOrder?: number;
} & RuleFields;

function flowRow(userId: string, id: string, b: FlowInput, sortOrder: number) {
  const computed = !!b.ruleSource;
  return {
    id,
    user_id: userId,
    year: b.year,
    months: b.months,
    type: b.type,
    name: b.name ?? null,
    uncertain: computed ? false : b.uncertain ?? false,
    value: computed ? null : b.value ?? null,
    low_value: computed ? null : b.lowValue ?? null,
    high_value: computed ? null : b.highValue ?? null,
    is_ghost: b.isGhost ?? false,
    enabled: b.enabled !== false,
    sort_order: sortOrder,
    ...ruleColumns(b),
  };
}

async function nextFlowOrder(userId: string): Promise<number> {
  const { data, error } = await supabase
    .from("forecast_flows")
    .select("sort_order")
    .eq("user_id", userId)
    .order("sort_order", { ascending: false })
    .limit(1);
  check(error, "Loading forecast flows failed");
  return data?.length ? Number(data[0].sort_order) + 1 : 0;
}

tool(
  "list_forecast_flows",
  "List cash-flow forecast entries for a year: typed flows, computed (rule) flows with their rule spec and monthly target, and the real records linked onto the forecast (expenses, plans, deposits marked 'Show in Forecast').",
  { year: z.number().int().optional() },
  async ({ year }) => {
    const userId = await ensureUserId();
    const y = year ?? new Date().getFullYear();
    const [flowRes, expRes, planRes, depRes] = await Promise.all([
      supabase.from("forecast_flows").select("*").eq("user_id", userId).eq("year", y).order("sort_order"),
      supabase
        .from("expenses")
        .select("id, date, amount, note, category, forecast_enabled")
        .eq("user_id", userId)
        .eq("in_forecast", true)
        .gte("month_key", `${y}-01`)
        .lte("month_key", `${y}-12`),
      supabase
        .from("plans")
        .select("id, month_key, target_date, amount, note, category, forecast_enabled")
        .eq("user_id", userId)
        .eq("in_forecast", true)
        .gte("month_key", `${y}-01`)
        .lte("month_key", `${y}-12`),
      supabase
        .from("account_transactions")
        .select("id, amount, base_amount, note, created_at, forecast_enabled")
        .eq("user_id", userId)
        .eq("transaction_type", "deposit")
        .eq("in_forecast", true)
        .gte("created_at", `${y}-01-01`)
        .lt("created_at", `${y + 1}-01-01`),
    ]);
    check(flowRes.error, "Loading forecast flows failed");
    check(expRes.error, "Loading linked expenses failed");
    check(planRes.error, "Loading linked plans failed");
    check(depRes.error, "Loading linked deposits failed");
    return json({
      year: y,
      flows: (flowRes.data ?? []).map(forecastFlowJson),
      linked: [
        ...(expRes.data ?? []).map((r) => ({
          kind: "expense",
          id: r.id,
          month: Number(String(r.date).slice(5, 7)),
          type: "out",
          amount: Number(r.amount),
          name: r.note || r.category || "Expense",
          enabled: r.forecast_enabled !== false,
        })),
        ...(planRes.data ?? []).map((r) => ({
          kind: "plan",
          id: r.id,
          month: Number(String(r.target_date ?? `${r.month_key}-01`).slice(5, 7)),
          type: "out",
          amount: Number(r.amount),
          name: r.note || r.category || "Plan",
          enabled: r.forecast_enabled !== false,
        })),
        ...(depRes.data ?? []).map((r) => ({
          kind: "deposit",
          id: r.id,
          month: Number(String(r.created_at).slice(5, 7)),
          type: "in",
          amount: r.base_amount !== null ? Number(r.base_amount) : Number(r.amount),
          name: r.note || "Income",
          enabled: r.forecast_enabled !== false,
        })),
      ],
    });
  },
);

tool(
  "add_forecast_flow",
  "Add a forecast cash flow: money in or out, in specific months of a year, certain (value) or uncertain (lowValue..highValue). Pass ruleSource to create a computed flow that totals real records per month instead (with an optional monthly target).",
  flowShape,
  async (b) => {
    const userId = await ensureUserId();
    const id = newId();
    const sortOrder = b.sortOrder ?? (await nextFlowOrder(userId));
    const { error } = await supabase.from("forecast_flows").insert(flowRow(userId, id, b, sortOrder));
    check(error, "Creating forecast flow failed");
    return json({ id, ...b, sortOrder });
  },
);

tool(
  "add_forecast_flows",
  "Add several forecast flows at once (the app's importer). All or nothing.",
  { flows: z.array(z.object(flowShape)).min(1).max(500) },
  async ({ flows }) => {
    const userId = await ensureUserId();
    const start = await nextFlowOrder(userId);
    const rows = flows.map((f, i) => flowRow(userId, newId(), f, f.sortOrder ?? start + i));
    const { error } = await supabase.from("forecast_flows").insert(rows);
    check(error, "Creating forecast flows failed");
    return json({ created: rows.map((r) => ({ id: r.id, name: r.name, year: r.year })) });
  },
);

tool(
  "update_forecast_flow",
  "Update a forecast flow: amounts, months, name, year, direction, on/off, order, or its rule settings (including the monthly target). clearRule turns a computed flow back into a typed one. Omitted fields are left unchanged.",
  {
    flowId: z.string().uuid(),
    year: z.number().int().optional(),
    months: z.array(z.number().int().min(1).max(12)).optional(),
    type: z.enum(["in", "out"]).optional(),
    name: z.string().nullable().optional(),
    value: z.number().nullable().optional(),
    uncertain: z.boolean().optional(),
    lowValue: z.number().nullable().optional(),
    highValue: z.number().nullable().optional(),
    isGhost: z.boolean().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
    clearRule: z.boolean().optional().describe("Stop computing: this becomes an ordinary typed flow"),
    ...ruleShape,
  },
  async ({ flowId, ...u }) => {
    const userId = await ensureUserId();
    const moneyOrNull = (v: number | null) => (v === null ? null : money(v));
    const patch: Record<string, unknown> = {};
    if (u.year !== undefined) patch.year = u.year;
    if (u.months !== undefined) patch.months = u.months;
    if (u.type !== undefined) patch.type = u.type;
    if (u.name !== undefined) patch.name = u.name;
    if (u.value !== undefined) patch.value = moneyOrNull(u.value);
    if (u.uncertain !== undefined) patch.uncertain = u.uncertain;
    if (u.lowValue !== undefined) patch.low_value = moneyOrNull(u.lowValue);
    if (u.highValue !== undefined) patch.high_value = moneyOrNull(u.highValue);
    if (u.isGhost !== undefined) patch.is_ghost = u.isGhost;
    if (u.enabled !== undefined) patch.enabled = u.enabled;
    if (u.sortOrder !== undefined) patch.sort_order = u.sortOrder;
    // Rule fields patch individually so a target can be set without restating
    // the whole rule.
    if (u.ruleSource !== undefined) patch.rule_source = u.ruleSource;
    if (u.ruleAccountIds !== undefined) patch.rule_account_ids = u.ruleAccountIds;
    if (u.ruleCategoryIds !== undefined) patch.rule_category_ids = u.ruleCategoryIds;
    if (u.ruleExcludeLinked !== undefined) patch.rule_exclude_linked = u.ruleExcludeLinked;
    if (u.ruleProjection !== undefined) patch.rule_projection = u.ruleProjection;
    if (u.ruleProjectionWindow !== undefined) patch.rule_projection_window = u.ruleProjectionWindow;
    if (u.ruleFixedValue !== undefined) patch.rule_fixed_value = u.ruleFixedValue;
    if (u.ruleTargetValue !== undefined) patch.rule_target_value = u.ruleTargetValue;
    if (u.clearRule) patch.rule_source = null;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const { error, count } = await supabase
      .from("forecast_flows")
      .update(patch, { count: "exact" })
      .eq("id", flowId)
      .eq("user_id", userId);
    check(error, "Updating forecast flow failed");
    if (!count) throw new Error("Forecast flow not found");
    return json({ updated: flowId });
  },
);

tool(
  "delete_forecast_flow",
  "Delete a forecast flow (typed or computed). Real records a rule was totalling are not touched.",
  { flowId: z.string().uuid() },
  async ({ flowId }) => {
    const userId = await ensureUserId();
    const { error, count } = await supabase
      .from("forecast_flows")
      .delete({ count: "exact" })
      .eq("id", flowId)
      .eq("user_id", userId);
    check(error, "Deleting forecast flow failed");
    if (!count) throw new Error("Forecast flow not found");
    return json({ deleted: flowId });
  },
);

tool(
  "set_forecast_link",
  "Turn a real record's forecast card on or off without touching money or the ledger. inForecast marks it as its own line on the Forecast page; forecastEnabled mutes or unmutes it. Marking a record takes it out of any grouped line.",
  {
    kind: z.enum(["expense", "plan", "deposit"]),
    id: z.string().uuid(),
    inForecast: z.boolean().optional(),
    forecastEnabled: z.boolean().optional(),
  },
  async ({ kind, id, inForecast, forecastEnabled }) => {
    const userId = await ensureUserId();
    const patch: Record<string, unknown> = {};
    if (inForecast !== undefined) {
      patch.in_forecast = inForecast;
      if (inForecast) patch.forecast_flow_id = null;
    }
    if (forecastEnabled !== undefined) patch.forecast_enabled = forecastEnabled;
    if (Object.keys(patch).length === 0) throw new Error("Nothing to update");
    const table = kind === "expense" ? "expenses" : kind === "plan" ? "plans" : "account_transactions";
    let q = supabase
      .from(table)
      .update(patch, { count: "exact" })
      .eq("id", id)
      .eq("user_id", userId);
    // The flag only means anything on deposits among ledger rows.
    if (kind === "deposit") q = q.eq("transaction_type", "deposit");
    const { error, count } = await q;
    check(error, "Updating forecast link failed");
    if (!count) throw new Error(`${kind} not found`);
    return json({ kind, id, inForecast, forecastEnabled });
  },
);

tool(
  "list_pickable_expenses",
  "Expenses in a month range that a 'picked' forecast flow could take as members, each saying whether it's already marked or grouped.",
  {
    fromMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    toMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  },
  async ({ fromMonth, toMonth }) => {
    const userId = await ensureUserId();
    const rows = await allRows(
      (from, to) =>
        supabase
          .from("expenses")
          .select("id, month_key, date, amount, note, category, account_id, in_forecast, forecast_flow_id")
          .eq("user_id", userId)
          .gte("month_key", fromMonth)
          .lte("month_key", toMonth)
          .order("date")
          .order("id")
          .range(from, to),
      "Loading expenses failed",
    );
    return json({
      expenses: rows.map((r) => ({
        id: r.id,
        date: r.date || `${r.month_key}-01`,
        amount: Number(r.amount),
        note: r.note ?? undefined,
        category: r.category ?? undefined,
        accountId: r.account_id ?? undefined,
        inForecast: !!r.in_forecast,
        forecastFlowId: r.forecast_flow_id ?? undefined,
      })),
    });
  },
);

tool(
  "set_flow_members",
  "Make exactly these expenses the members of a 'picked' forecast flow. Joining a group clears the expense's own forecast mark: a record has one home on the forecast, so it can't count twice.",
  { flowId: z.string().uuid(), expenseIds: z.array(z.string().uuid()) },
  async ({ flowId, expenseIds }) => {
    const userId = await ensureUserId();
    const { data: flow, error: flowErr } = await supabase
      .from("forecast_flows")
      .select("rule_source")
      .eq("id", flowId)
      .eq("user_id", userId)
      .maybeSingle();
    check(flowErr, "Loading forecast flow failed");
    if (!flow) throw new Error("Forecast flow not found");
    if (flow.rule_source !== "picked") {
      throw new Error("Only a flow with ruleSource 'picked' takes members");
    }
    // Release the previous members first, then claim the new set.
    const { error: clearErr } = await supabase
      .from("expenses")
      .update({ forecast_flow_id: null })
      .eq("user_id", userId)
      .eq("forecast_flow_id", flowId);
    check(clearErr, "Releasing members failed");
    for (let i = 0; i < expenseIds.length; i += 100) {
      const { error } = await supabase
        .from("expenses")
        .update({ forecast_flow_id: flowId, in_forecast: false })
        .eq("user_id", userId)
        .in("id", expenseIds.slice(i, i + 100));
      check(error, "Assigning members failed");
    }
    return json({ flowId, members: expenseIds.length });
  },
);

tool(
  "evaluate_forecast_rules",
  "Compute what each computed (rule) flow is worth per month in a year, the same way the Forecast page does: real totals for closed months, the target or projection after. Read-only.",
  { year: z.number().int().optional() },
  async ({ year }) => {
    const userId = await ensureUserId();
    const y = year ?? new Date().getFullYear();
    const { data: flowData, error: flowErr } = await supabase
      .from("forecast_flows")
      .select("*")
      .eq("user_id", userId)
      .eq("year", y)
      .not("rule_source", "is", null)
      .order("sort_order");
    check(flowErr, "Loading forecast flows failed");
    const defs = (flowData ?? []).map((r) => ({
      ...forecastFlowJson(r),
      rule: forecastFlowJson(r).rule!,
    }));
    if (defs.length === 0) return json({ year: y, flows: [] });

    const window = Math.max(1, ...defs.map((f) => f.rule.projectionWindow));
    const fromMonth = addMonths(`${y}-01`, -window);
    const toMonth = `${y}-12`;
    const now = currentMonthKey();

    type Row = {
      monthKey: string;
      amount: number;
      accountId?: string;
      categoryId?: string;
      inForecast: boolean;
      forecastFlowId?: string;
    };
    const load = async (source: string): Promise<Row[]> => {
      if (source === "deposits") {
        // Deposits have no month_key: the month comes from created_at, and rules
        // aggregate in base, so they contribute their base snapshot.
        const rows = await allRows(
          (from, to) =>
            supabase
              .from("account_transactions")
              .select("id, created_at, amount, base_amount, to_account_id, in_forecast")
              .eq("user_id", userId)
              .eq("transaction_type", "deposit")
              .order("id")
              .range(from, to),
          "Loading deposits failed",
        );
        return rows
          .map((r) => ({
            monthKey: String(r.created_at ?? "").slice(0, 7),
            amount: Number(r.base_amount ?? r.amount) || 0,
            accountId: r.to_account_id ?? undefined,
            inForecast: !!r.in_forecast,
          }))
          .filter((r) => r.monthKey >= fromMonth && r.monthKey <= toMonth);
      }
      const table = source === "plans" ? "plans" : "expenses";
      const dateCol = source === "plans" ? "target_date" : "date";
      const rows = await allRows(
        (from, to) =>
          supabase
            .from(table)
            .select(`id, month_key, ${dateCol}, amount, account_id, category_id, in_forecast, forecast_flow_id`)
            .eq("user_id", userId)
            .gte("month_key", fromMonth)
            .lte("month_key", toMonth)
            .order("id")
            .range(from, to),
        `Loading ${table} failed`,
      );
      return rows.map((r) => ({
        monthKey: String(r[dateCol] || r.month_key).slice(0, 7),
        amount: Number(r.amount) || 0,
        accountId: r.account_id ?? undefined,
        categoryId: r.category_id ?? undefined,
        inForecast: !!r.in_forecast,
        forecastFlowId: r.forecast_flow_id ?? undefined,
      }));
    };

    const sources = new Set(defs.map((f) => (f.rule.source === "picked" ? "expenses" : String(f.rule.source))));
    const cache = new Map<string, Row[]>();
    for (const s of sources) cache.set(s, await load(s));

    const flows = defs.map((def) => {
      const rule = def.rule;
      const picked = rule.source === "picked";
      const rows = cache.get(picked ? "expenses" : String(rule.source)) ?? [];
      const accounts = new Set(rule.accountIds as string[]);
      const categories = new Set(rule.categoryIds as string[]);
      const byMonth = new Map<string, number>();
      for (const r of rows) {
        if (picked) {
          if (r.forecastFlowId !== def.id) continue;
        } else {
          if (accounts.size > 0 && (!r.accountId || !accounts.has(r.accountId))) continue;
          if (categories.size > 0 && (!r.categoryId || !categories.has(r.categoryId))) continue;
          if (rule.excludeLinked && (r.inForecast || r.forecastFlowId)) continue;
        }
        byMonth.set(r.monthKey, (byMonth.get(r.monthKey) ?? 0) + r.amount);
      }
      // Projection learns only from closed months.
      const closed = [...byMonth.entries()]
        .filter(([m]) => m < now)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(-rule.projectionWindow)
        .map(([, v]) => v);
      const projected = projectValue(
        { projection: String(rule.projection), fixedValue: rule.fixedValue },
        closed,
      );
      const monthNumbers = picked
        ? [...byMonth.keys()].map((k) => Number(k.slice(5, 7))).sort((a, b) => a - b)
        : (def.months as number[]);
      const months = monthNumbers
        .filter((m) => m >= 1 && m <= 12)
        .map((m) => {
          const key = `${y}-${String(m).padStart(2, "0")}`;
          const actual = byMonth.get(key) ?? 0;
          const target = picked ? undefined : rule.targetValue;
          let value: number;
          if (picked) value = actual;
          else if (target !== undefined && key >= now) value = target;
          else if (key <= now) value = actual;
          else value = projected;
          return { month: m, value: money(value), actual: money(actual), target };
        });
      return { id: def.id, name: def.name, type: def.type, enabled: def.enabled, months };
    });
    return json({ year: y, flows });
  },
);

// -------------------------------------------------------------------- start

const transport = new StdioServerTransport();
await server.connect(transport);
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
