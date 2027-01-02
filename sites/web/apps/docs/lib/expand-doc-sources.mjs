import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandSources, sourceFragmentSources } from './doc-source-map.mjs';

const cwdSnippetsDir = path.resolve(process.cwd(), 'snippets');
const moduleRelativeSnippetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'snippets');
const defaultSnippetsDir = existsSync(cwdSnippetsDir) ? cwdSnippetsDir : moduleRelativeSnippetsDir;
const SAFE_SNIPPET_PATH_RE = /^[a-z0-9-]+(?:\/[a-z0-9-]+)*\.(?:ts|tsx|js|mjs|yaml|yml|json)$/;

function inferSnippetLang(src) {
  const ext = path.extname(src).slice(1).toLowerCase();
  if (ext === 'mjs') return 'js';
  if (ext === 'yml') return 'yaml';
  return ext || 'ts';
}

export function renderCodeSnippet(src, title, snippetsDir, preloadedSnippets) {
  if (!src || !SAFE_SNIPPET_PATH_RE.test(src) || src.includes('..')) {
    throw new Error(`Invalid CodeSnippet src "${src}" (must be a kebab-case relative file under snippets/)`);
  }
  let code;
  if (!snippetsDir && preloadedSnippets && typeof preloadedSnippets[src] === 'string') {
    code = preloadedSnippets[src];
  } else {
    const absRoot = path.resolve(snippetsDir ?? defaultSnippetsDir);
    const absFile = path.resolve(absRoot, src);
    if (!absFile.startsWith(`${absRoot}${path.sep}`) || !existsSync(absFile)) {
      throw new Error(`CodeSnippet file "${src}" was not found under sites/web/apps/docs/snippets/`);
    }
    code = readFileSync(absFile, 'utf8');
  }
  const normalizedCode = code.replace(/\r\n/g, '\n').trimEnd();
  const lang = inferSnippetLang(src);
  const safeTitle = title ? ` title="${String(title).replace(/"/g, '')}"` : '';
  return `\`\`\`${lang}${safeTitle}\n${normalizedCode}\n\`\`\``;
}

function escapeCell(value) {
  const normalized = String(value ?? '').replaceAll('\n', ' ').trim();
  return normalized
    .split(/(`[^`]*`)/g)
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`')) {
        return part.replaceAll('|', '\\|');
      }
      return part
        .replaceAll('|', '\\|')
        .replaceAll('{', '\\{')
        .replaceAll('}', '\\}')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
    })
    .join('');
}

export function renderGeneratedDocSource(command, generatedSources, match) {
  const source = commandSources[command]?.source;
  if (!source) {
    throw new Error(`Command "${command}" is not in the docs source allowlist`);
  }
  const generated = generatedSources?.[command];
  if (!generated || !Array.isArray(generated.examples) || generated.examples.length === 0) {
    throw new Error(`Generated source for "${command}" is missing or empty`);
  }
  if (generated.source !== source) {
    throw new Error(`Generated source for "${command}" points to unexpected path ${generated.source}`);
  }
  const examples = match ? generated.examples.filter((example) => example.includes(match)) : generated.examples;
  if (examples.length === 0) {
    throw new Error(`No examples for "${command}" match ${JSON.stringify(match)}`);
  }
  return `\`\`\`bash\n${examples.join('\n')}\n\`\`\``;
}

export function renderNodePolicy(generatedSources) {
  const source = sourceFragmentSources.nodePolicy;
  const generated = generatedSources?.nodePolicy;
  if (!generated || !Number.isSafeInteger(generated.requiredMajor) || generated.requiredMajor < 1) {
    throw new Error('Generated Node policy is missing or invalid');
  }
  if (generated.source !== source) {
    throw new Error(`Generated Node policy points to unexpected path ${generated.source}`);
  }
  return String(generated.requiredMajor);
}

export function renderErrorCatalogMarkdown(errorsCatalog, areaFilter) {
  if (!errorsCatalog || !Array.isArray(errorsCatalog.areas)) {
    throw new Error('Generated errors catalog is missing or invalid');
  }
  const areas = areaFilter
    ? errorsCatalog.areas.filter((item) => item.area === areaFilter)
    : errorsCatalog.areas;
  if (areaFilter && areas.length === 0) {
    throw new Error(`Error catalog area "${areaFilter}" was not found`);
  }

  const total = areas.reduce((sum, item) => sum + item.codes.length, 0);
  const lines = [
    `**${total}** error code${total === 1 ? '' : 's'} across **${areas.length}** area${areas.length === 1 ? '' : 's'}.`,
    '',
  ];

  for (const group of areas) {
    lines.push(`## ${group.area}`, '');
    lines.push('| Code | HTTP | Retryable | Message & Hint |');
    lines.push('| --- | --- | --- | --- |');
    for (const entry of group.codes) {
      const http = entry.httpStatus ?? '—';
      const retryable = entry.retryable ? 'yes' : 'no';
      const detail = entry.hint
        ? `${escapeCell(entry.message)} Hint: ${escapeCell(entry.hint)}`
        : escapeCell(entry.message);
      lines.push(`| \`${escapeCell(entry.code)}\` | ${http} | ${retryable} | ${detail} |`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

export function renderCliReferenceMarkdown(cliReference, groupFilter) {
  if (!cliReference || !Array.isArray(cliReference.groups)) {
    throw new Error('Generated CLI reference is missing or invalid');
  }
  const groups = groupFilter
    ? cliReference.groups.filter((item) => item.group === groupFilter)
    : cliReference.groups;
  if (groupFilter && groups.length === 0) {
    throw new Error(`CLI reference group "${groupFilter}" was not found`);
  }

  const total = groups.reduce((sum, item) => sum + item.commands.length, 0);
  const lines = [
    `**${total}** CLI command${total === 1 ? '' : 's'} across **${groups.length}** group${groups.length === 1 ? '' : 's'}.`,
    '',
    'Run `kb --help` or `kb <group> --help` in your installed environment to see commands registered by installed plugins.',
    '',
  ];

  for (const group of groups) {
    lines.push(`## ${group.group}`, '');
    lines.push('| Command | Description | Flags |');
    lines.push('| --- | --- | --- |');
    for (const cmd of group.commands) {
      const flagsText = cmd.flags.length
        ? cmd.flags.map((flag) => `\`--${escapeCell(flag.name)}\` (${escapeCell(flag.type)})`).join(', ')
        : '—';
      lines.push(`| \`kb ${escapeCell(cmd.name)}\` | ${escapeCell(cmd.description || '—')} | ${flagsText} |`);
    }
    lines.push('');

    const withExamples = group.commands.filter((cmd) => cmd.examples.length > 0);
    if (withExamples.length > 0) {
      lines.push('### Examples', '', '```bash');
      for (const cmd of withExamples) {
        for (const ex of cmd.examples.slice(0, 3)) {
          lines.push(ex);
        }
      }
      lines.push('```', '');
    }
  }

  return lines.join('\n').trimEnd();
}

export function renderSdkExportsMarkdown(sdkExports, packageFilter) {
  if (!sdkExports || !Array.isArray(sdkExports.packages)) {
    throw new Error('Generated SDK exports snapshot is missing or invalid');
  }
  const packages = packageFilter
    ? sdkExports.packages.filter((pkg) => pkg.name === packageFilter)
    : sdkExports.packages;
  if (packageFilter && packages.length === 0) {
    throw new Error(`SDK package "${packageFilter}" was not found`);
  }

  const lines = [];
  for (const pkg of packages) {
    lines.push(`## ${pkg.name}`, '');
    for (const entry of pkg.entrypoints) {
      const importPath = entry.subpath === '.' ? pkg.name : `${pkg.name}${entry.subpath.slice(1)}`;
      lines.push(`### \`${importPath}\``, '');
      lines.push(`**${entry.exports.length}** export${entry.exports.length === 1 ? '' : 's'}.`, '');
      lines.push('| Export | Kind |');
      lines.push('| --- | --- |');
      for (const sym of entry.exports) {
        lines.push(`| \`${escapeCell(sym.name)}\` | ${escapeCell(sym.kind)} |`);
      }
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd();
}

export function syncDocSources(mdx, docPath = '<MDX>', generatedSources, snapshots = {}) {
  let result = mdx.replace(
    /<CommandExamples\s+command="([^"]+)"(?:\s+match="([^"]+)")?\s*\/>/g,
    (_match, command, exampleMatch) => {
      try {
        return renderGeneratedDocSource(command, generatedSources?.commands, exampleMatch);
      } catch (error) {
        throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  );

  result = result.replaceAll('<NodePolicy />', () => {
    try {
      return renderNodePolicy(generatedSources);
    } catch (error) {
      throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  if (result.includes('<ErrorCatalog')) {
    result = result.replace(/<ErrorCatalog(?:\s+area="([^"]+)")?\s*\/>/g, (_match, area) => {
      try {
        return renderErrorCatalogMarkdown(snapshots.errorsCatalog, area);
      } catch (error) {
        throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  if (result.includes('<CliReference')) {
    result = result.replace(/<CliReference(?:\s+group="([^"]+)")?\s*\/>/g, (_match, group) => {
      try {
        return renderCliReferenceMarkdown(snapshots.cliReference, group);
      } catch (error) {
        throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  if (result.includes('<SdkExports')) {
    result = result.replace(/<SdkExports(?:\s+package="([^"]+)")?\s*\/>/g, (_match, pkg) => {
      try {
        return renderSdkExportsMarkdown(snapshots.sdkExports, pkg);
      } catch (error) {
        throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  if (result.includes('<CodeSnippet')) {
    result = result.replace(
      /<CodeSnippet\s+src="([^"]+)"(?:\s+title="([^"]+)")?\s*\/>/g,
      (_match, src, title) => {
        try {
          return renderCodeSnippet(src, title, snapshots?.snippetsDir, generatedSources?.codeSnippets);
        } catch (error) {
          throw new Error(`${docPath}: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    );
  }

  return result;
}

export function extractSourceDirectives(mdx) {
  const directives = [];
  const patterns = [
    /<CommandExamples\s+command="([^"]+)"(?:\s+match="([^"]+)")?\s*\/>/g,
    /<NodePolicy\s*\/>/g,
    /<ErrorCatalog(?:\s+area="([^"]+)")?\s*\/>/g,
    /<CliReference(?:\s+group="([^"]+)")?\s*\/>/g,
    /<SdkExports(?:\s+package="([^"]+)")?\s*\/>/g,
    /<CodeSnippet\s+src="([^"]+)"(?:\s+title="([^"]+)")?\s*\/>/g,
  ];
  for (const pattern of patterns) {
    for (const match of mdx.matchAll(pattern)) {
      directives.push(match[0].replace(/\s+/g, ' ').trim());
    }
  }
  return directives.sort();
}

export function computeSourceHash(frontmatter, body) {
  const normalizedTitle = String(frontmatter?.title ?? '').trim().replace(/\s+/g, ' ');
  const normalizedDescription = String(frontmatter?.description ?? '').trim().replace(/\s+/g, ' ');
  const normalizedBody = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  const payload = JSON.stringify({
    title: normalizedTitle,
    description: normalizedDescription,
    body: normalizedBody,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 12);
}
