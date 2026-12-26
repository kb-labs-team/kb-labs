import { compileMDX } from 'next-mdx-remote/rsc';
import rehypePrettyCode, { type Options as PrettyCodeOptions } from 'rehype-pretty-code';
import remarkGfm from 'remark-gfm';

import { MdxComponents } from '@/components/MdxComponents';
import {
  getResolvedPage,
  type DocLocale,
  type Frontmatter,
  type HeadingItem,
  type ResolvedDocPage,
} from './resolved-docs';
import { docsShikiThemes } from './shiki-themes';

const prettyCodeOptions: PrettyCodeOptions = {
  theme: docsShikiThemes,
  keepBackground: false,
  defaultLang: 'plaintext',
  bypassInlineCode: true,
};

export type { Frontmatter, HeadingItem, ResolvedDocPage };

export async function getDocPage(locale: string, slugParts: string[]) {
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  const resolved = getResolvedPage(safeLocale, slugParts);
  if (!resolved) return null;

  const compiled = await compileMDX<Frontmatter>({
    source: resolved.resolvedMarkdown,
    components: MdxComponents,
    options: {
      parseFrontmatter: false,
      mdxOptions: {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [[rehypePrettyCode, prettyCodeOptions]],
      },
    },
  });

  return {
    ...resolved,
    content: compiled.content,
  };
}

export function extractHeadings(locale: string, slugParts: string[]): HeadingItem[] {
  const safeLocale: DocLocale = locale === 'ru' ? 'ru' : 'en';
  return getResolvedPage(safeLocale, slugParts)?.headings ?? [];
}
