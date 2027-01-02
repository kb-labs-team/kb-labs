import type { ThemeRegistrationRaw } from 'shiki';

export const kbGraphiteLight: ThemeRegistrationRaw = {
  name: 'kb-graphite-light',
  type: 'light',
  colors: {
    'editor.background': '#ffffff',
    'editor.foreground': '#18181b',
  },
  settings: [
    {
      settings: {
        foreground: '#18181b',
      },
    },
    {
      scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
      settings: {
        foreground: '#8b909a',
      },
    },
    {
      scope: [
        'punctuation',
        'meta.brace',
        'meta.delimiter',
        'keyword.operator',
        'punctuation.separator',
        'punctuation.terminator',
      ],
      settings: {
        foreground: '#787d87',
      },
    },
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'variable.language',
      ],
      settings: {
        foreground: '#5e636e',
      },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'entity.name.type',
        'entity.name.class',
        'support.type',
        'support.class',
        'entity.name.tag',
        'support.class.component',
        'support.type.property-name',
        'entity.name.section',
      ],
      settings: {
        foreground: '#09090b',
      },
    },
    {
      scope: [
        'string',
        'string.quoted',
        'string.template',
        'string.unquoted',
        'constant.other.symbol',
      ],
      settings: {
        foreground: '#3f3f46',
      },
    },
    {
      scope: [
        'constant',
        'constant.numeric',
        'constant.language',
        'constant.character',
        'entity.other.attribute-name',
      ],
      settings: {
        foreground: '#27272a',
      },
    },
  ],
};

export const kbGraphiteDark: ThemeRegistrationRaw = {
  name: 'kb-graphite-dark',
  type: 'dark',
  colors: {
    'editor.background': '#0c0d10',
    'editor.foreground': '#e2e5ec',
  },
  settings: [
    {
      settings: {
        foreground: '#e2e5ec',
      },
    },
    {
      scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
      settings: {
        foreground: '#5c6473',
      },
    },
    {
      scope: [
        'punctuation',
        'meta.brace',
        'meta.delimiter',
        'keyword.operator',
        'punctuation.separator',
        'punctuation.terminator',
      ],
      settings: {
        foreground: '#6f7887',
      },
    },
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'variable.language',
      ],
      settings: {
        foreground: '#949dab',
      },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'entity.name.type',
        'entity.name.class',
        'support.type',
        'support.class',
        'entity.name.tag',
        'support.class.component',
        'support.type.property-name',
        'entity.name.section',
      ],
      settings: {
        foreground: '#ffffff',
      },
    },
    {
      scope: [
        'string',
        'string.quoted',
        'string.template',
        'string.unquoted',
        'constant.other.symbol',
      ],
      settings: {
        foreground: '#b6becb',
      },
    },
    {
      scope: [
        'constant',
        'constant.numeric',
        'constant.language',
        'constant.character',
        'entity.other.attribute-name',
      ],
      settings: {
        foreground: '#d0d5df',
      },
    },
  ],
};

/** Shared monochrome graphite theme pair for MDX code blocks and playgrounds. */
export const docsShikiThemes = {
  light: kbGraphiteLight,
  dark: kbGraphiteDark,
} as const;
