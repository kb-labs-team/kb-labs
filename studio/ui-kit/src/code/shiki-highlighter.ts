/**
 * Zero-WASM, zero-Worker Shiki highlighter powered by `@shikijs/engine-javascript`.
 * Safe for strict Tauri CSP and headless/jsdom environments.
 */

import { createHighlighterCore, type HighlighterCore, type LanguageInput, type ThemeInput } from '@shikijs/core';
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript';
import type { CodeToken, CodeTokenLines } from '../content/UIDiffViewer';

export const DEFAULT_CHUNK_SIZE = 250;
export const MAX_HIGHLIGHT_LINES = 5000;
export const MAX_HIGHLIGHT_BYTES = 300_000;

const LIGHT_THEME = 'github-light-default';
const DARK_THEME = 'github-dark-default';

const LANG_ALIASES = new Map<string, string>([
  ['ts', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['js', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['sh', 'shellscript'],
  ['bash', 'shellscript'],
  ['zsh', 'shellscript'],
  ['shell', 'shellscript'],
  ['fish', 'shellscript'],
  ['yml', 'yaml'],
  ['py', 'python'],
  ['md', 'markdown'],
  ['rs', 'rust'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['cs', 'csharp'],
  ['c++', 'cpp'],
  ['cc', 'cpp'],
  ['hpp', 'cpp'],
  ['h', 'c'],
  ['rb', 'ruby'],
  ['tf', 'hcl'],
  ['gql', 'graphql'],
  ['patch', 'diff'],
  ['env', 'ini'],
  ['json5', 'json'],
]);

const LANG_LOADERS: Record<string, () => Promise<LanguageInput>> = {
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  json: () => import('@shikijs/langs/json'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  yaml: () => import('@shikijs/langs/yaml'),
  toml: () => import('@shikijs/langs/toml'),
  markdown: () => import('@shikijs/langs/markdown'),
  mdx: () => import('@shikijs/langs/mdx'),
  css: () => import('@shikijs/langs/css'),
  scss: () => import('@shikijs/langs/scss'),
  less: () => import('@shikijs/langs/less'),
  html: () => import('@shikijs/langs/html'),
  xml: () => import('@shikijs/langs/xml'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  go: () => import('@shikijs/langs/go'),
  rust: () => import('@shikijs/langs/rust'),
  python: () => import('@shikijs/langs/python'),
  sql: () => import('@shikijs/langs/sql'),
  diff: () => import('@shikijs/langs/diff'),
  graphql: () => import('@shikijs/langs/graphql'),
  java: () => import('@shikijs/langs/java'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  swift: () => import('@shikijs/langs/swift'),
  c: () => import('@shikijs/langs/c'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  php: () => import('@shikijs/langs/php'),
  ruby: () => import('@shikijs/langs/ruby'),
  hcl: () => import('@shikijs/langs/hcl'),
  prisma: () => import('@shikijs/langs/prisma'),
  ini: () => import('@shikijs/langs/ini'),
  dockerfile: () => import('@shikijs/langs/dockerfile'),
  makefile: () => import('@shikijs/langs/makefile'),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguages = new Set<string>();
const pendingLanguages = new Map<string, Promise<boolean>>();

function normalizeLanguage(lang: string | undefined): string | undefined {
  if (!lang) {
    return undefined;
  }
  const lower = lang.trim().toLowerCase();
  if (!lower || lower === 'text' || lower === 'plaintext' || lower === 'txt') {
    return undefined;
  }
  const canonical = LANG_ALIASES.get(lower) ?? lower;
  return LANG_LOADERS[canonical] ? canonical : undefined;
}

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import('@shikijs/themes/github-light-default'),
      import('@shikijs/themes/github-dark-default'),
    ]).then(([lightMod, darkMod]) =>
      createHighlighterCore({
        themes: [lightMod as unknown as ThemeInput, darkMod as unknown as ThemeInput],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
    );
  }
  return highlighterPromise;
}

async function ensureLanguageLoaded(highlighter: HighlighterCore, lang: string): Promise<boolean> {
  if (loadedLanguages.has(lang)) {
    return true;
  }
  let pending = pendingLanguages.get(lang);
  if (!pending) {
    const loader = LANG_LOADERS[lang];
    if (!loader) {
      return false;
    }
    pending = loader()
      .then(async (mod) => {
        await highlighter.loadLanguage(mod);
        loadedLanguages.add(lang);
        return true;
      })
      .catch(() => false)
      .finally(() => {
        pendingLanguages.delete(lang);
      });
    pendingLanguages.set(lang, pending);
  }
  return pending;
}

function scheduleNextFrame(cb: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(cb);
  } else {
    setTimeout(cb, 0);
  }
}

export interface TokenizeTimeSlicedOptions {
  chunkSize?: number;
  maxLines?: number;
  maxBytes?: number;
}

/**
 * Progressive, cancellable, JS-engine Shiki line tokenizer.
 * Frame 0 always stays plain text; tokens arrive in chunks of ~250 lines.
 */
export function tokenizeLinesTimeSliced(
  lines: string[],
  lang: string | undefined,
  isDark: boolean,
  onUpdate: (tokens: CodeTokenLines) => void,
  signal: AbortSignal,
  options?: TokenizeTimeSlicedOptions,
): void {
  const canonicalLang = normalizeLanguage(lang);
  if (!canonicalLang || lines.length === 0 || signal.aborted) {
    return;
  }

  const maxLines = options?.maxLines ?? MAX_HIGHLIGHT_LINES;
  const maxBytes = options?.maxBytes ?? MAX_HIGHLIGHT_BYTES;
  const chunkSize = Math.max(1, options?.chunkSize ?? DEFAULT_CHUNK_SIZE);

  if (lines.length > maxLines) {
    return;
  }

  let totalBytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    totalBytes += (lines[i]?.length ?? 0) + 1;
    if (totalBytes > maxBytes) {
      return;
    }
  }

  void (async () => {
    try {
      const highlighter = await getHighlighter();
      if (signal.aborted) {
        return;
      }
      const loaded = await ensureLanguageLoaded(highlighter, canonicalLang);
      if (!loaded || signal.aborted) {
        return;
      }

      const theme = isDark ? DARK_THEME : LIGHT_THEME;
      const result: (readonly CodeToken[])[] = new Array(lines.length);
      let cursor = 0;

      const processChunk = () => {
        if (signal.aborted) {
          return;
        }
        const end = Math.min(lines.length, cursor + chunkSize);
        const sliceCode = lines.slice(cursor, end).join('\n');
        const tokenized = highlighter.codeToTokens(sliceCode, {
          lang: canonicalLang,
          theme,
        });

        for (let i = 0; i < end - cursor; i += 1) {
          const lineTokens = tokenized.tokens[i] ?? [];
          result[cursor + i] = lineTokens.map((t) => ({
            content: t.content,
            color: t.color,
            fontStyle: t.fontStyle,
          }));
        }

        cursor = end;
        onUpdate(result.slice());

        if (cursor < lines.length && !signal.aborted) {
          scheduleNextFrame(processChunk);
        }
      };

      scheduleNextFrame(processChunk);
    } catch {
      // Leave plain text rendered if highlighting fails for any grammar edge case.
    }
  })();
}

/**
 * Dispose the singleton highlighter (used by tests for clean isolation).
 */
export function resetCodeHighlighterForTests(): void {
  if (highlighterPromise) {
    void highlighterPromise.then((h) => h.dispose()).catch(() => undefined);
  }
  highlighterPromise = null;
  loadedLanguages.clear();
  pendingLanguages.clear();
}
