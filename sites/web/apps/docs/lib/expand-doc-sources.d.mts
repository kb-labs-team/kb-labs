export type GeneratedDocSources = {
  commands: Record<string, { source: string; examples: string[] }>;
  nodePolicy: { source: string; requiredMajor: number };
  codeSnippets?: Record<string, string>;
};

export type ErrorsCatalogSnapshot = {
  source: string;
  version: number;
  totalCodes: number;
  environmentVariables: string[];
  areas: Array<{
    area: string;
    codes: Array<{
      code: string;
      stage?: string;
      severity?: string;
      retryable: boolean;
      processExitClass?: string;
      httpStatus?: number;
      message: string;
      hint?: string;
    }>;
  }>;
};

export type CliReferenceSnapshot = {
  sources: string[];
  totalCommands: number;
  groups: Array<{
    group: string;
    commands: Array<{
      name: string;
      description: string;
      flags: Array<{ name: string; type: string; description?: string }>;
      examples: string[];
      source: string;
    }>;
  }>;
};

export type SdkExportsSnapshot = {
  packages: Array<{
    name: string;
    packageJson: string;
    entrypoints: Array<{
      subpath: string;
      source: string;
      exports: Array<{ name: string; kind: 'value' | 'type' }>;
    }>;
  }>;
};

export type DocSnapshots = {
  errorsCatalog?: ErrorsCatalogSnapshot;
  cliReference?: CliReferenceSnapshot;
  sdkExports?: SdkExportsSnapshot;
  snippetsDir?: string;
};

export function renderCodeSnippet(
  src: string,
  title?: string,
  snippetsDir?: string,
  preloadedSnippets?: Record<string, string>,
): string;

export function renderGeneratedDocSource(
  command: string,
  generatedSources: GeneratedDocSources['commands'] | undefined,
  match?: string,
): string;
export function renderNodePolicy(generatedSources: GeneratedDocSources | undefined): string;
export function renderErrorCatalogMarkdown(errorsCatalog: ErrorsCatalogSnapshot | undefined, areaFilter?: string): string;
export function renderCliReferenceMarkdown(cliReference: CliReferenceSnapshot | undefined, groupFilter?: string): string;
export function renderSdkExportsMarkdown(sdkExports: SdkExportsSnapshot | undefined, packageFilter?: string): string;
export function syncDocSources(
  mdx: string,
  docPath?: string,
  generatedSources?: GeneratedDocSources,
  snapshots?: DocSnapshots,
): string;
export function extractSourceDirectives(mdx: string): string[];
export function computeSourceHash(
  frontmatter: { title?: unknown; description?: unknown },
  body: string,
): string;
