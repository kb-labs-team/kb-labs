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
  'devkit:no-unapproved-ignores': {
    titleKey: 'standards.catalog.devkitNoUnapprovedIgnores.title',
    rationaleKey: 'standards.catalog.devkitNoUnapprovedIgnores.rationale',
  },
  'devkit:launchrail': {
    titleKey: 'standards.catalog.devkitLaunchrail.title',
    rationaleKey: 'standards.catalog.devkitLaunchrail.rationale',
  },
  'devkit:exports': {
    titleKey: 'standards.catalog.devkitExports.title',
    rationaleKey: 'standards.catalog.devkitExports.rationale',
  },
  'devkit:naming': {
    titleKey: 'standards.catalog.devkitNaming.title',
    rationaleKey: 'standards.catalog.devkitNaming.rationale',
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
  'diff-guard:no-ts-ignore': {
    titleKey: 'standards.catalog.diffGuardNoTsIgnore.title',
    rationaleKey: 'standards.catalog.diffGuardNoTsIgnore.rationale',
  },
  'diff-guard:no-explicit-as-any': {
    titleKey: 'standards.catalog.diffGuardNoExplicitAsAny.title',
    rationaleKey: 'standards.catalog.diffGuardNoExplicitAsAny.rationale',
  },
  'diff-guard:no-handrolled-logger-cast': {
    titleKey: 'standards.catalog.diffGuardNoHandrolledLogger.title',
    rationaleKey: 'standards.catalog.diffGuardNoHandrolledLogger.rationale',
  },
  'diff-guard:no-console-log': {
    titleKey: 'standards.catalog.diffGuardNoConsoleLog.title',
    rationaleKey: 'standards.catalog.diffGuardNoConsoleLog.rationale',
  },
  'ext:studio-ui-kit-baseline': {
    titleKey: 'standards.catalog.extStudioUiKitBaseline.title',
    rationaleKey: 'standards.catalog.extStudioUiKitBaseline.rationale',
  },
  'ext:qa-release-false-baseline': {
    titleKey: 'standards.catalog.extQaReleaseFalseBaseline.title',
    rationaleKey: 'standards.catalog.extQaReleaseFalseBaseline.rationale',
  },
  'ext:e2e-mock-burnlist': {
    titleKey: 'standards.catalog.extE2eMockBurnlist.title',
    rationaleKey: 'standards.catalog.extE2eMockBurnlist.rationale',
  },
  'ext:test-pyramid-baseline': {
    titleKey: 'standards.catalog.extTestPyramidBaseline.title',
    rationaleKey: 'standards.catalog.extTestPyramidBaseline.rationale',
  },
  'ext:boundary-exceptions': {
    titleKey: 'standards.catalog.extBoundaryExceptions.title',
    rationaleKey: 'standards.catalog.extBoundaryExceptions.rationale',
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
  const devkitTitleMatch = /^Devkit rule:\s*(.+)$/i.exec(std.title);
  if (devkitTitleMatch?.[1]) {
    return t(
      'standards.catalog.genericDevkitCheck.title',
      { check: devkitTitleMatch[1] },
      std.title,
    );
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

  const diffGuardMatch = /^Checked on newly added lines matching (.+)\.$/i.exec(std.rationale);
  if (diffGuardMatch?.[1]) {
    return t(
      'standards.catalog.genericDiffGuard.rationale',
      { glob: diffGuardMatch[1] },
      std.rationale,
    );
  }
  const externalMatch = /^External shrink-only baseline tracked in (.+)\.$/i.exec(std.rationale);
  if (externalMatch?.[1]) {
    return t(
      'standards.catalog.genericExternalBaseline.rationale',
      { path: externalMatch[1] },
      std.rationale,
    );
  }
  const devkitMatch = /^Enforced by kb-devkit fast check "([^"]+)"\.$/i.exec(std.rationale);
  if (devkitMatch?.[1]) {
    return t(
      'standards.catalog.genericDevkitCheck.rationale',
      { check: devkitMatch[1] },
      std.rationale,
    );
  }

  return std.rationale;
}

export function getLocalizedViolationMessage(
  rawMessage: string,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): string {
  const prodMatch = /^(.+) has (\d+) code lines \(error ceiling (\d+)\)\.$/.exec(rawMessage);
  if (prodMatch?.[1] && prodMatch[2] && prodMatch[3]) {
    return t(
      'standards.violation.prodLines',
      {
        path: prodMatch[1],
        lines: formatNumber(Number(prodMatch[2]), undefined, locale),
        limit: formatNumber(Number(prodMatch[3]), undefined, locale),
      },
      rawMessage,
    );
  }
  const testMatch = /^(.+) has (\d+) code lines \(test error ceiling (\d+)\)\.$/.exec(rawMessage);
  if (testMatch?.[1] && testMatch[2] && testMatch[3]) {
    return t(
      'standards.violation.testLines',
      {
        path: testMatch[1],
        lines: formatNumber(Number(testMatch[2]), undefined, locale),
        limit: formatNumber(Number(testMatch[3]), undefined, locale),
      },
      rawMessage,
    );
  }
  const extMatch = /^(.+): (\d+) (?:baseline )?item\(s\) \((.+)\)$/.exec(rawMessage);
  if (extMatch?.[1] && extMatch[2] && extMatch[3]) {
    return t(
      'standards.violation.externalItems',
      {
        scope: extMatch[1],
        count: formatNumber(Number(extMatch[2]), undefined, locale),
        source: extMatch[3],
      },
      rawMessage,
    );
  }
  return rawMessage;
}

export function getLocalizedViolationHint(
  rawHint: string | undefined,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): string | undefined {
  if (!rawHint) {
    return undefined;
  }
  const prodHintMatch = /^Decompose (.+) into cohesive modules under (\d+) code lines\.$/.exec(
    rawHint,
  );
  if (prodHintMatch?.[1] && prodHintMatch[2]) {
    return t(
      'standards.violation.decomposeProdHint',
      {
        path: prodHintMatch[1],
        warn: formatNumber(Number(prodHintMatch[2]), undefined, locale),
      },
      rawHint,
    );
  }
  const testHintMatch = /^Split large test suite (.+) by scenario or module boundary\.$/.exec(
    rawHint,
  );
  if (testHintMatch?.[1]) {
    return t('standards.violation.splitTestHint', { path: testHintMatch[1] }, rawHint);
  }
  const extHintMatch =
    /^(?:Burn down legacy exceptions in|Cover remaining items for) (.+) and (?:shrink|remove them from) (.+)\.$/.exec(
      rawHint,
    );
  if (extHintMatch?.[1] && extHintMatch[2]) {
    return t(
      'standards.violation.externalHint',
      { scope: extHintMatch[1], source: extHintMatch[2] },
      rawHint,
    );
  }
  return rawHint;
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
  if (/disabled via runtime settings/i.test(raw)) {
    return t('provider.reason.knipDisabled', undefined, raw);
  }
  if (/knip has not been scanned yet|on-demand check:\s*refresh providers/i.test(raw)) {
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
