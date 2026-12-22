import { formatIcuMessage } from '@kb-labs/studio-hooks';
import type { PluginI18nDictionaryV1, SupportedStudioLocale } from '@kb-labs/plugin-contracts/i18n';
import ruErrors from './locales/ru/errors.json';

interface CatalogErrorTranslation {
  message?: string;
  hint?: string;
  hintWithoutCorrelationId?: string;
}

const PLATFORM_ERROR_TRANSLATIONS: Record<SupportedStudioLocale, Record<string, CatalogErrorTranslation>> = {
  en: {},
  ru: ruErrors as Record<string, CatalogErrorTranslation>,
};

export interface ErrorEnvelopeLike {
  code: string;
  message: string;
  hint: string;
  correlationId?: string;
  details?: Readonly<Record<string, unknown>>;
}

export interface PresentedError {
  code: string;
  message: string;
  hint: string;
  correlationId?: string;
  localized: boolean;
}

function toTemplateParams(envelope: ErrorEnvelopeLike): Record<string, string | number> {
  const params: Record<string, string | number> = {};
  if (envelope.details) {
    for (const [key, value] of Object.entries(envelope.details)) {
      if (typeof value === 'string' || typeof value === 'number') {
        params[key] = value;
      }
    }
  }
  if (envelope.correlationId) {
    params.correlationId = envelope.correlationId;
  }
  return params;
}

function tryFormat(
  template: string | undefined,
  params: Readonly<Record<string, string | number>>,
  locale: SupportedStudioLocale,
): string | null {
  if (!template) { return null; }
  const res = formatIcuMessage(template, params, locale);
  return res.ok ? res.text : null;
}

/**
 * Browser-safe ADR-0049 error presenter.
 * - Preserves `code`, `correlationId`, and wire fallback text verbatim.
 * - Never allows plugin dictionaries to override `KB_*` platform codes.
 * - Applies independent per-field fallback (`message` / `hint`) so missing
 *   interpolation params never leak raw `{placeholder}` tokens.
 */
export function presentError(
  envelope: ErrorEnvelopeLike,
  options: {
    locale: SupportedStudioLocale;
    pluginId?: string;
    pluginDictionary?: PluginI18nDictionaryV1 | null;
  },
): PresentedError {
  const { locale, pluginDictionary } = options;
  if (locale === 'en') {
    return {
      code: envelope.code,
      message: envelope.message,
      hint: envelope.hint,
      ...(envelope.correlationId ? { correlationId: envelope.correlationId } : {}),
      localized: false,
    };
  }

  const params = toTemplateParams(envelope);
  const isPlatformCode = envelope.code.startsWith('KB_');
  const translation: CatalogErrorTranslation | undefined = isPlatformCode
    ? PLATFORM_ERROR_TRANSLATIONS[locale]?.[envelope.code]
    : pluginDictionary?.errors?.[envelope.code];

  const hintTemplate = envelope.correlationId
    ? translation?.hint
    : (translation?.hintWithoutCorrelationId ?? translation?.hint);

  const message = tryFormat(translation?.message, params, locale) ?? envelope.message;
  const hint = tryFormat(hintTemplate, params, locale) ?? envelope.hint;

  return {
    code: envelope.code,
    message,
    hint,
    ...(envelope.correlationId ? { correlationId: envelope.correlationId } : {}),
    localized: message !== envelope.message || hint !== envelope.hint,
  };
}
