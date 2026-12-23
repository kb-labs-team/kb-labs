import { z } from 'zod';

export const CURRENCY_CODES = ['USD', 'EUR', 'RUB'] as const;
export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export const ITEM_CATEGORIES = ['infra', 'domain', 'cloud', 'ai', 'saas', 'other'] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const BILLING_CYCLES = ['monthly', 'quarterly', 'yearly', 'usage'] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

export const DEFAULT_EXCHANGE_RATES: Record<CurrencyCode, number> = {
  USD: 1,
  EUR: 1.08,
  RUB: 0.011,
};

export const FinopsItemConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().min(1).optional(),
  category: z.enum(ITEM_CATEGORIES).default('infra'),
  amount: z.number().nonnegative(),
  currency: z.enum(CURRENCY_CODES).default('USD'),
  cycle: z.enum(BILLING_CYCLES).default('monthly'),
  /** ISO date YYYY-MM-DD of the next scheduled renewal/payment. */
  nextDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  autoRenew: z.boolean().default(false),
  billingUrl: z.string().url().optional(),
  paymentHint: z.string().optional(),
  notes: z.string().optional(),
  remindDays: z.array(z.number().int().positive()).default([14, 7, 3, 1]),
  enabled: z.boolean().default(true),
});

export type FinopsItemConfig = z.infer<typeof FinopsItemConfigSchema>;

export const CiThresholdsSchema = z.object({
  dailyRunnerHoursWarn: z.number().positive().default(12),
  macosShareWarnPct: z.number().min(0).max(100).default(25),
  wastedShareWarnPct: z.number().min(0).max(100).default(35),
  redCronStreakWarn: z.number().int().positive().default(3),
  cacheWarnBytes: z.number().positive().default(8 * 1024 * 1024 * 1024), // 8 GiB (GH limit is 10 GiB)
});

export type CiThresholds = z.infer<typeof CiThresholdsSchema>;

export const GithubActionsRepoConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).optional(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'Expected owner/repo format'),
  tokenEnv: z.string().min(1).default('KB_FINOPS_GITHUB_TOKEN'),
  workflows: z.array(z.string().min(1)).default([]),
  windowDays: z.number().int().min(1).max(90).default(7),
  maxRunsPerRepo: z.number().int().min(1).max(100).default(40),
  thresholds: CiThresholdsSchema.default({
    dailyRunnerHoursWarn: 12,
    macosShareWarnPct: 25,
    wastedShareWarnPct: 35,
    redCronStreakWarn: 3,
    cacheWarnBytes: 8 * 1024 * 1024 * 1024,
  }),
});

export type GithubActionsRepoConfig = z.infer<typeof GithubActionsRepoConfigSchema>;

export const BudgetConfigSchema = z.object({
  monthlyLimit: z.number().positive().optional(),
  warnPct: z.number().min(0).max(100).default(85),
});

export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

export const ScheduleConfigSchema = z.object({
  syncCron: z.string().min(1).default('0 */2 * * *'),
  retentionDays: z.number().int().min(1).max(365).default(90),
});

export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

export const ExchangeRatesSchema = z.object({
  USD: z.number().positive().default(DEFAULT_EXCHANGE_RATES.USD),
  EUR: z.number().positive().default(DEFAULT_EXCHANGE_RATES.EUR),
  RUB: z.number().positive().default(DEFAULT_EXCHANGE_RATES.RUB),
});

export const FinopsConfigSchema = z.object({
  baseCurrency: z.enum(CURRENCY_CODES).default('USD'),
  /** Exchange rates expressed as USD per 1 unit of currency. */
  exchangeRates: ExchangeRatesSchema.default(DEFAULT_EXCHANGE_RATES),
  budget: BudgetConfigSchema.default({ warnPct: 85 }),
  items: z.array(FinopsItemConfigSchema).default([]),
  githubActions: z.array(GithubActionsRepoConfigSchema).default([]),
  schedule: ScheduleConfigSchema.default({ syncCron: '0 */2 * * *', retentionDays: 90 }),
});

export type FinopsConfig = z.infer<typeof FinopsConfigSchema>;

export const EMPTY_FINOPS_CONFIG: FinopsConfig = FinopsConfigSchema.parse({});
