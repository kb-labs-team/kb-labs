import {
  DEFAULT_EXCHANGE_RATES,
  type BillingCycle,
  type CurrencyCode,
  type FinopsConfig,
  type PaymentRecord,
  type RenewalItemView,
  type RenewalStatus,
  type RenewalsSummary,
} from '../contracts/index.js';

const MS_PER_DAY = 86_400_000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseIsoDateUtc(dateStr: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new Error(`Invalid ISO date "${dateStr}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  return new Date(Date.UTC(year, month, day));
}

function formatIsoDateUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function daysInUtcMonth(year: number, monthZeroBased: number): number {
  return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
}

/** Advance a YYYY-MM-DD date by one billing cycle, clamping end-of-month safely. */
export function advanceDueDate(dateStr: string, cycle: BillingCycle): string {
  const dt = parseIsoDateUtc(dateStr);
  if (cycle === 'usage') {
    return formatIsoDateUtc(dt);
  }
  const monthsToAdd = cycle === 'yearly' ? 12 : cycle === 'quarterly' ? 3 : 1;
  const totalMonths = dt.getUTCFullYear() * 12 + dt.getUTCMonth() + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const targetDay = Math.min(dt.getUTCDate(), daysInUtcMonth(targetYear, targetMonth));
  return formatIsoDateUtc(new Date(Date.UTC(targetYear, targetMonth, targetDay)));
}

export function convertCurrency(
  amount: number,
  from: CurrencyCode,
  to: CurrencyCode,
  rates: Partial<Record<CurrencyCode, number>> = DEFAULT_EXCHANGE_RATES,
): number {
  if (from === to) {
    return round2(amount);
  }
  const fromUsd = rates[from] ?? DEFAULT_EXCHANGE_RATES[from];
  const toUsd = rates[to] ?? DEFAULT_EXCHANGE_RATES[to];
  if (!fromUsd || !toUsd) {
    return round2(amount);
  }
  return round2((amount * fromUsd) / toUsd);
}

export function toMonthlyAmount(amount: number, cycle: BillingCycle): number {
  if (cycle === 'yearly') return round2(amount / 12);
  if (cycle === 'quarterly') return round2(amount / 3);
  return round2(amount);
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function diffDaysUtc(targetDateStr: string, now: Date): number {
  const target = parseIsoDateUtc(targetDateStr);
  const today = startOfUtcDay(now);
  return Math.round((target.getTime() - today.getTime()) / MS_PER_DAY);
}

function classifyStatus(daysUntilDue: number, remindDays: number[], enabled: boolean): RenewalStatus {
  if (!enabled) return 'disabled';
  if (daysUntilDue < 0) return 'overdue';
  const maxRemind = remindDays.length > 0 ? Math.max(...remindDays) : 14;
  if (daysUntilDue <= maxRemind) return 'due_soon';
  return 'upcoming';
}

export function evaluateRenewals(
  config: FinopsConfig,
  paymentRecords: readonly PaymentRecord[],
  now = new Date(),
): RenewalsSummary {
  const latestPaymentByItem = new Map<string, PaymentRecord>();
  for (const record of paymentRecords) {
    const existing = latestPaymentByItem.get(record.itemId);
    if (!existing || Date.parse(record.paidAt) > Date.parse(existing.paidAt)) {
      latestPaymentByItem.set(record.itemId, record);
    }
  }

  const items: RenewalItemView[] = config.items.map((item) => {
    const latestPayment = latestPaymentByItem.get(item.id);
    const effectiveDueDate =
      latestPayment && latestPayment.nextDueDate > item.nextDueDate
        ? latestPayment.nextDueDate
        : item.nextDueDate;
    const baseAmount = convertCurrency(item.amount, item.currency, config.baseCurrency, config.exchangeRates);
    const monthlyBaseAmount = item.enabled ? toMonthlyAmount(baseAmount, item.cycle) : 0;
    const daysUntilDue = diffDaysUtc(effectiveDueDate, now);
    const status = classifyStatus(daysUntilDue, item.remindDays, item.enabled);

    return {
      id: item.id,
      name: item.name,
      ...(item.provider ? { provider: item.provider } : {}),
      category: item.category,
      amount: item.amount,
      currency: item.currency,
      baseAmount,
      monthlyBaseAmount,
      cycle: item.cycle,
      nextDueDate: effectiveDueDate,
      daysUntilDue,
      status,
      autoRenew: item.autoRenew,
      ...(item.billingUrl ? { billingUrl: item.billingUrl } : {}),
      ...(item.paymentHint ? { paymentHint: item.paymentHint } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
      enabled: item.enabled,
      ...(latestPayment ? { lastPaidAt: latestPayment.paidAt } : {}),
    };
  });

  items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.daysUntilDue !== b.daysUntilDue) return a.daysUntilDue - b.daysUntilDue;
    return a.name.localeCompare(b.name);
  });

  const enabledItems = items.filter((item) => item.enabled);
  const monthlyBurn = round2(enabledItems.reduce((sum, item) => sum + item.monthlyBaseAmount, 0));
  const dueNext14d = round2(
    enabledItems
      .filter((item) => item.daysUntilDue >= 0 && item.daysUntilDue <= 14)
      .reduce((sum, item) => sum + item.baseAmount, 0),
  );
  const dueNext30d = round2(
    enabledItems
      .filter((item) => item.daysUntilDue >= 0 && item.daysUntilDue <= 30)
      .reduce((sum, item) => sum + item.baseAmount, 0),
  );
  const overdueCount = enabledItems.filter((item) => item.status === 'overdue').length;
  const dueSoonCount = enabledItems.filter((item) => item.status === 'due_soon').length;

  const recentPayments = [...paymentRecords]
    .sort((a, b) => Date.parse(b.paidAt) - Date.parse(a.paidAt))
    .slice(0, 50);

  return {
    baseCurrency: config.baseCurrency,
    monthlyBurn,
    yearlyBurn: round2(monthlyBurn * 12),
    dueNext14d,
    dueNext30d,
    overdueCount,
    dueSoonCount,
    items,
    recentPayments,
  };
}
