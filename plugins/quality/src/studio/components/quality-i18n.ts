import {
  formatNumber,
  type LocaleTranslateParams,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type {
  HotspotFileEntry,
  ProviderHealthSummary,
} from '../../contracts/index.js';

export type TranslateFn = (
  key: string,
  params?: LocaleTranslateParams,
  fallback?: string,
) => string;

interface StandardLikeTitle {
  id?: string;
  standardId?: string;
  title: string;
}

interface StandardLikeRationale {
  id?: string;
  standardId?: string;
  rationale: string;
}

const STANDARD_CATALOG_KEYS: Record<string, { titleKey: string; rationaleKey: string }> = {
  'arch:zone-boundaries': {
    titleKey: 'standards.catalog.archZoneBoundaries.title',
    rationaleKey: 'standards.catalog.archZoneBoundaries.rationale',
  },
  'arch:sibling-isolation': {
    titleKey: 'standards.catalog.archSiblingIsolation.title',
    rationaleKey: 'standards.catalog.archSiblingIsolation.rationale',
  },
  'arch:runtime-boundaries': {
    titleKey: 'standards.catalog.archRuntimeBoundaries.title',
    rationaleKey: 'standards.catalog.archRuntimeBoundaries.rationale',
  },
  'arch:circular-dependencies': {
    titleKey: 'standards.catalog.archCircular.title',
    rationaleKey: 'standards.catalog.archCircular.rationale',
  },
  'devkit:deps': {
    titleKey: 'standards.catalog.devkitDeps.title',
    rationaleKey: 'standards.catalog.devkitDeps.rationale',
  },
  'devkit:zone-boundaries': {
    titleKey: 'standards.catalog.devkitDeps.title',
    rationaleKey: 'standards.catalog.devkitDeps.rationale',
  },
  'devkit:circular': {
    titleKey: 'standards.catalog.devkitCircular.title',
    rationaleKey: 'standards.catalog.devkitCircular.rationale',
  },
  'devkit:circular-deps': {
    titleKey: 'standards.catalog.devkitCircular.title',
    rationaleKey: 'standards.catalog.devkitCircular.rationale',
  },
  'devkit:structure': {
    titleKey: 'standards.catalog.devkitStructure.title',
    rationaleKey: 'standards.catalog.devkitStructure.rationale',
  },
  'devkit:package_json': {
    titleKey: 'standards.catalog.devkitPackageJson.title',
    rationaleKey: 'standards.catalog.devkitPackageJson.rationale',
  },
  'devkit:tsconfig': {
    titleKey: 'standards.catalog.devkitTsconfig.title',
    rationaleKey: 'standards.catalog.devkitTsconfig.rationale',
  },
  'devkit:tsup': {
    titleKey: 'standards.catalog.devkitTsup.title',
    rationaleKey: 'standards.catalog.devkitTsup.rationale',
  },
  'devkit:studio-standards': {
    titleKey: 'standards.catalog.devkitStudioStandards.title',
    rationaleKey: 'standards.catalog.devkitStudioStandards.rationale',
  },
  'devkit:check': {
    titleKey: 'standards.catalog.devkitCheck.title',
    rationaleKey: 'standards.catalog.devkitCheck.rationale',
  },
  'knip:files': {
    titleKey: 'standards.catalog.knipFiles.title',
    rationaleKey: 'standards.catalog.knipFiles.rationale',
  },
  'knip:unused-files': {
    titleKey: 'standards.catalog.knipFiles.title',
    rationaleKey: 'standards.catalog.knipFiles.rationale',
  },
  'knip:exports': {
    titleKey: 'standards.catalog.knipExports.title',
    rationaleKey: 'standards.catalog.knipExports.rationale',
  },
  'knip:unused-exports': {
    titleKey: 'standards.catalog.knipExports.title',
    rationaleKey: 'standards.catalog.knipExports.rationale',
  },
  'knip:dependencies': {
    titleKey: 'standards.catalog.knipDependencies.title',
    rationaleKey: 'standards.catalog.knipDependencies.rationale',
  },
  'knip:unused-dependencies': {
    titleKey: 'standards.catalog.knipDependencies.title',
    rationaleKey: 'standards.catalog.knipDependencies.rationale',
  },
  'knip:unlisted': {
    titleKey: 'standards.catalog.knipUnlisted.title',
    rationaleKey: 'standards.catalog.knipUnlisted.rationale',
  },
  'knip:unlisted-dependencies': {
    titleKey: 'standards.catalog.knipUnlisted.title',
    rationaleKey: 'standards.catalog.knipUnlisted.rationale',
  },
};

export function getLocalizedStandardTitle(
  std: StandardLikeTitle,
  t: TranslateFn,
): string {
  const id = std.id ?? std.standardId ?? '';
  if (id === 'budgets:prod-file-error') {
    const match = /(\d+)/.exec(std.title);
    if (match?.[1]) {
      return t(
        'standards.catalog.prodFileError.titleWithLimit',
        { limit: match[1] },
        std.title,
      );
    }
    return t('standards.catalog.prodFileError.title', undefined, std.title);
  }
  if (id === 'budgets:test-file-error') {
    const match = /(\d+)/.exec(std.title);
    if (match?.[1]) {
      return t(
        'standards.catalog.testFileError.titleWithLimit',
        { limit: match[1] },
        std.title,
      );
    }
    return t('standards.catalog.testFileError.title', undefined, std.title);
  }

  const entry = STANDARD_CATALOG_KEYS[id];
  if (entry) {
    return t(entry.titleKey, undefined, std.title);
  }
  return std.title;
}

export function getLocalizedStandardRationale(
  std: StandardLikeRationale,
  t: TranslateFn,
): string {
  const id = std.id ?? std.standardId ?? '';
  if (id === 'budgets:prod-file-error') {
    return t('standards.catalog.prodFileError.rationale', undefined, std.rationale);
  }
  if (id === 'budgets:test-file-error') {
    return t('standards.catalog.testFileError.rationale', undefined, std.rationale);
  }

  const entry = STANDARD_CATALOG_KEYS[id];
  if (entry) {
    return t(entry.rationaleKey, undefined, std.rationale);
  }
  return std.rationale;
}

export function getLocalizedProviderReason(
  provider: Pick<ProviderHealthSummary, 'id' | 'reason'>,
  t: TranslateFn,
): string | null {
  const raw = provider.reason?.trim();
  if (!raw) {
    return null;
  }

  if (/no devkit\.yaml/i.test(raw)) {
    return t('provider.reason.noDevkitConfig', undefined, raw);
  }
  if (/kb-devkit.*not installed/i.test(raw)) {
    return t('provider.reason.noDevkitBinary', undefined, raw);
  }
  if (/no knip configuration/i.test(raw)) {
    return t('provider.reason.noKnipConfig', undefined, raw);
  }
  if (/knip has not been scanned yet/i.test(raw)) {
    return t('provider.reason.knipNotScanned', undefined, raw);
  }
  if (/knip.*not installed/i.test(raw)) {
    return t('provider.reason.noKnipBinary', undefined, raw);
  }
  if (/no enabled diff guards/i.test(raw)) {
    return t('provider.reason.noDiffGuards', undefined, raw);
  }

  return raw;
}

export function buildLocalizedFileSignals(
  file: HotspotFileEntry,
  isGitRepo: boolean,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): string[] {
  const signals: string[] = [];

  if (file.budgetStatus === 'error') {
    signals.push(
      t(
        'hotspots.drawer.signal.overError',
        { limit: formatNumber(file.budgetError, undefined, locale) },
        `Exceeds ${file.budgetError}-line hard limit`,
      ),
    );
  } else if (file.budgetStatus === 'under-ceiling') {
    signals.push(
      t(
        'hotspots.drawer.signal.underCeiling',
        { limit: formatNumber(file.budgetError, undefined, locale) },
        `Ratcheted above ${file.budgetError}-line limit`,
      ),
    );
  } else if (file.budgetStatus === 'warn') {
    signals.push(
      t(
        'hotspots.drawer.signal.overWarn',
        { warn: formatNumber(file.budgetWarn, undefined, locale) },
        `Above ${file.budgetWarn}-line warning threshold`,
      ),
    );
  }

  if (isGitRepo && file.commits >= 3) {
    signals.push(
      t('hotspots.drawer.signal.churn', { commits: file.commits }),
    );
  }

  if (isGitRepo && file.fixCommits >= 2) {
    signals.push(
      t('hotspots.drawer.signal.fixChurn', { fixes: file.fixCommits }),
    );
  }

  if (file.deepLinesCount > 0) {
    signals.push(
      t(
        'hotspots.drawer.signal.deepNesting',
        {
          max: file.maxIndent,
          deep: formatNumber(file.deepLinesCount, undefined, locale),
        },
        `Nesting depth ${file.maxIndent} (${file.deepLinesCount} deep lines)`,
      ),
    );
  } else if (file.maxIndent >= 6) {
    signals.push(
      t(
        'hotspots.drawer.signal.maxNesting',
        { max: file.maxIndent },
        `Max nesting depth ${file.maxIndent}`,
      ),
    );
  }

  if (isGitRepo && file.netDelta >= 50) {
    signals.push(
      t(
        'hotspots.drawer.signal.netGrowth',
        { delta: `+${formatNumber(file.netDelta, undefined, locale)}` },
        `Fast growth (+${file.netDelta} lines)`,
      ),
    );
  }

  return signals;
}
