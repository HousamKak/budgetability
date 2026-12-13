/**
 * Pure money logic, kept identical to the app's src/lib/currency.ts and the
 * private helpers in src/lib/data-service.ts. No I/O, so it can be tested alone.
 *
 * Rates are always stored as units of the currency per 1 USD (USD itself is 1),
 * whatever the base currency is. Pair rates derive from that.
 */
export const CURRENCY_CODES = ["USD", "AED", "LBP"] as const;
export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export const DEFAULT_RATES: Record<Exclude<CurrencyCode, "USD">, number> = {
  AED: 3.6725,
  LBP: 89500,
};

export type CurrencySettings = {
  baseCurrency: CurrencyCode;
  rates: Partial<Record<CurrencyCode, number>>;
};

export type MoneyByCurrency = Partial<Record<CurrencyCode, number>>;

export function isCurrencyCode(v: unknown): v is CurrencyCode {
  return typeof v === "string" && (CURRENCY_CODES as readonly string[]).includes(v);
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

function rateOf(s: CurrencySettings, code: CurrencyCode): number {
  if (code === "USD") return 1;
  const r = s.rates[code];
  return r && r > 0 ? r : DEFAULT_RATES[code];
}

/** Units of `to` per 1 unit of `from`, unrounded. */
export function rateBetween(s: CurrencySettings, from: CurrencyCode, to: CurrencyCode): number {
  if (from === to) return 1;
  return rateOf(s, to) / rateOf(s, from);
}

/** Convert through the USD anchor, rounded to 2 decimals. */
export function convert(
  s: CurrencySettings,
  amount: number,
  from: CurrencyCode,
  to: CurrencyCode,
): number {
  if (from === to) return amount;
  return round2((amount * rateOf(s, to)) / rateOf(s, from));
}

/** Apply an explicit pair rate (units of target per 1 source), 2 decimals. */
export const convertAt = (amount: number, rate: number): number => round2(amount * rate);

/**
 * Base-currency value of a native amount, using the per-transaction override
 * when given, else the Settings rate. `rate` is undefined for base-currency
 * amounts, where there is nothing to record.
 */
export function baseSnapshot(
  s: CurrencySettings,
  amount: number,
  currency: CurrencyCode,
  exchangeRate?: number,
): { baseAmount: number; rate: number | undefined } {
  if (currency === s.baseCurrency) return { baseAmount: amount, rate: undefined };
  const rate =
    exchangeRate && exchangeRate > 0 ? exchangeRate : rateBetween(s, currency, s.baseCurrency);
  return { baseAmount: convertAt(amount, rate), rate };
}

/** Total base value of a per-currency map. */
export function sumToBase(s: CurrencySettings, amounts: MoneyByCurrency): number {
  let total = 0;
  for (const code of Object.keys(amounts) as CurrencyCode[]) {
    total += convert(s, amounts[code] ?? 0, code, s.baseCurrency);
  }
  return round2(total);
}

export function addMoney(
  amounts: MoneyByCurrency,
  code: CurrencyCode,
  delta: number,
): MoneyByCurrency {
  return { ...amounts, [code]: round2((amounts[code] ?? 0) + delta) };
}

/** Each currency pays back its share of what was natively deducted. */
export function refundsForDecrease(
  baseCurrency: CurrencyCode,
  net: MoneyByCurrency,
  decreaseBase: number,
  currentBase: number,
): Array<{ currency: CurrencyCode; amount: number }> {
  const fraction = currentBase > 0 ? Math.min(1, decreaseBase / currentBase) : 1;
  const refunds: Array<{ currency: CurrencyCode; amount: number }> = [];
  for (const code of Object.keys(net) as CurrencyCode[]) {
    const share = round2((net[code] ?? 0) * fraction);
    if (share > 0) refunds.push({ currency: code, amount: share });
  }
  // Nothing natively tracked (legacy data): fall back to a base refund.
  if (refunds.length === 0 && decreaseBase > 0) {
    refunds.push({ currency: baseCurrency, amount: decreaseBase });
  }
  return refunds;
}

/** The app's calendar week of a date within its month (weeks start Monday). */
export function weekIndexOfDate(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  return Math.floor((offset + (d - 1)) / 7);
}

/** Shift a "YYYY-MM" key by whole months. */
export function addMonths(monthKey: string, delta: number): string {
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export type RuleProjection = {
  projection: string;
  fixedValue?: number;
};

/** What a rule shows for a future month, from its recent closed months. */
export function projectValue(rule: RuleProjection, history: number[]): number {
  switch (rule.projection) {
    case "fixed":
      return rule.fixedValue ?? 0;
    case "last":
      return history.length ? history[history.length - 1] : 0;
    case "average":
      return history.length ? history.reduce((a, b) => a + b, 0) / history.length : 0;
    case "median": {
      if (!history.length) return 0;
      const s = [...history].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    }
    default:
      return 0;
  }
}
