import type {
  CliReferenceSnapshot,
  ErrorsCatalogSnapshot,
  GeneratedDocSources,
  SdkExportsSnapshot,
} from '../lib/expand-doc-sources.mjs';

export function collectGeneratedSources(): GeneratedDocSources;
export function collectErrorsCatalog(): ErrorsCatalogSnapshot;
export function collectCliReference(): CliReferenceSnapshot;
export function collectSdkExports(): SdkExportsSnapshot;
export function renderCommandExamples(
  command: string,
  generatedSources: GeneratedDocSources['commands'] | undefined,
  match?: string,
): string;
export function getDocsDir(): string;
