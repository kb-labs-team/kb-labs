import { describe, expect, it } from 'vitest';
import { FinopsConfigSchema } from '../src/contracts/config.js';
import { advanceDueDate, convertCurrency, evaluateRenewals, toMonthlyAmount } from '../src/core/ledger.js';

describe('finops ledger', () => {
  // case: S-405.2
  it('advances due dates across cycles and clamps end-of-month', () => {
    expect(advanceDueDate('2027-01-31', 'monthly')).toBe('2027-02-28');
    expect(advanceDueDate('2028-01-31', 'monthly')).toBe('2028-02-29');
    expect(advanceDueDate('2026-11-30', 'quarterly')).toBe('2027-02-28');
    expect(advanceDueDate('2026-12-23', 'yearly')).toBe('2027-12-23');
    expect(advanceDueDate('2026-12-23', 'usage')).toBe('2026-12-23');
  });

  // case: S-405.1
  it('converts currencies and normalizes billing cycles to monthly burn', () => {
    expect(convertCurrency(100, 'USD', 'USD')).toBe(100);
    expect(convertCurrency(10, 'EUR', 'USD', { USD: 1, EUR: 1.1, RUB: 0.01 })).toBe(11);
    expect(convertCurrency(1000, 'RUB', 'USD', { USD: 1, EUR: 1.1, RUB: 0.01 })).toBe(10);
    expect(toMonthlyAmount(120, 'yearly')).toBe(10);
    expect(toMonthlyAmount(90, 'quarterly')).toBe(30);
    expect(toMonthlyAmount(25, 'monthly')).toBe(25);
  });

  // case: S-405.1
  // case: S-405.2
  it('classifies overdue, due_soon, and upcoming items and folds payment history without editing config', () => {
    const config = FinopsConfigSchema.parse({
      baseCurrency: 'USD',
      exchangeRates: { USD: 1, EUR: 1.1, RUB: 0.01 },
      items: [
        {
          id: 'domain',
          name: 'kblabs.dev',
          category: 'domain',
          amount: 120,
          currency: 'USD',
          cycle: 'yearly',
          nextDueDate: '2026-12-20',
          remindDays: [14, 7],
        },
        {
          id: 'vps',
          name: 'Prod VPS',
          category: 'infra',
          amount: 20,
          currency: 'EUR',
          cycle: 'monthly',
          nextDueDate: '2026-12-28',
          remindDays: [7, 3],
        },
        {
          id: 'dns',
          name: 'DNS Pro',
          category: 'infra',
          amount: 1000,
          currency: 'RUB',
          cycle: 'monthly',
          nextDueDate: '2027-02-01',
          remindDays: [7],
        },
      ],
    });

    const now = new Date('2026-12-23T12:00:00Z');
    const beforePay = evaluateRenewals(config, [], now);
    expect(beforePay.overdueCount).toBe(1);
    expect(beforePay.dueSoonCount).toBe(1);
    expect(beforePay.monthlyBurn).toBe(42); // 10 (domain) + 22 (vps) + 10 (dns)
    expect(beforePay.dueNext14d).toBe(22); // vps only (domain is overdue < 0)
    expect(beforePay.items.map((item) => item.id)).toEqual(['domain', 'vps', 'dns']);

    const afterPay = evaluateRenewals(
      config,
      [
        {
          itemId: 'domain',
          paidAt: '2026-12-23T12:05:00Z',
          amount: 120,
          currency: 'USD',
          previousDueDate: '2026-12-20',
          nextDueDate: '2027-12-20',
        },
      ],
      now,
    );
    expect(afterPay.overdueCount).toBe(0);
    expect(afterPay.items.find((item) => item.id === 'domain')?.nextDueDate).toBe('2027-12-20');
    expect(afterPay.items.find((item) => item.id === 'domain')?.status).toBe('upcoming');
    expect(afterPay.items[0]?.id).toBe('vps');
  });
});
