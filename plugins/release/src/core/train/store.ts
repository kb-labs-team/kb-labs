/**
 * Release Train local state store under `<repoRoot>/.kb/release/trains/<trainId>/`.
 *
 * Uses atomic temp-file write + rename and strictly validates `trainId` to avoid
 * path traversal. All persisted payloads pass through `redactCredentials()`.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  ReleaseTrainCheckpointSchema,
  ReleaseTrainManifestSchema,
  ReleaseTrainRollbackReceiptSchema,
  TrainChangelogOutputSchema,
  TrainIdSchema,
  type ReleaseTrainCheckpoint,
  type ReleaseTrainManifest,
  type ReleaseTrainRollbackReceipt,
  type TrainChangelogOutput,
  type TrainDryRunOutput,
} from '../../contracts/schema/train.schema.js';
import { redactCredentials } from './manifest.js';
import { ReleaseTrainError } from './types.js';

export function trainsRootDir(repoRoot: string): string {
  return join(repoRoot, '.kb', 'release', 'trains');
}

export function trainDir(repoRoot: string, trainId: string): string {
  const parsed = TrainIdSchema.safeParse(trainId);
  if (!parsed.success) {
    throw new ReleaseTrainError('TRAIN_ID_INVALID', `Invalid trainId "${trainId}".`);
  }
  return join(trainsRootDir(repoRoot), parsed.data);
}

function writeAtomicJson(filePath: string, data: unknown): void {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const safe = redactCredentials(data);
  writeFileSync(tmpPath, `${JSON.stringify(safe, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);
}

function writeAtomicText(filePath: string, content: string): void {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, 'utf-8');
  renameSync(tmpPath, filePath);
}

export function saveTrainManifest(repoRoot: string, manifest: ReleaseTrainManifest): void {
  writeAtomicJson(join(trainDir(repoRoot, manifest.trainId), 'manifest.json'), manifest);
}

export function loadTrainManifest(repoRoot: string, trainId: string): ReleaseTrainManifest | null {
  const filePath = join(trainDir(repoRoot, trainId), 'manifest.json');
  if (!existsSync(filePath)) {
    return null;
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
  return ReleaseTrainManifestSchema.parse(raw);
}

export function saveTrainCheckpoint(repoRoot: string, checkpoint: ReleaseTrainCheckpoint): void {
  writeAtomicJson(join(trainDir(repoRoot, checkpoint.trainId), 'checkpoint.json'), checkpoint);
}

export function loadTrainCheckpoint(repoRoot: string, trainId: string): ReleaseTrainCheckpoint | null {
  const filePath = join(trainDir(repoRoot, trainId), 'checkpoint.json');
  if (!existsSync(filePath)) {
    return null;
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
  return ReleaseTrainCheckpointSchema.parse(raw);
}

export function saveTrainChangelog(repoRoot: string, output: TrainChangelogOutput): void {
  const dir = trainDir(repoRoot, output.trainId);
  writeAtomicJson(join(dir, 'changelog.json'), output);
  writeAtomicText(join(dir, 'changelog.md'), `${output.markdown}\n`);
}

export function loadTrainChangelog(repoRoot: string, trainId: string): TrainChangelogOutput | null {
  const filePath = join(trainDir(repoRoot, trainId), 'changelog.json');
  if (!existsSync(filePath)) {
    return null;
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
  return TrainChangelogOutputSchema.parse(raw);
}

export function saveTrainDryRun(repoRoot: string, output: TrainDryRunOutput): void {
  writeAtomicJson(join(trainDir(repoRoot, output.trainId), 'dry-run.json'), output);
}

export function saveRollbackReceipt(repoRoot: string, receipt: ReleaseTrainRollbackReceipt): void {
  const dir = join(trainDir(repoRoot, receipt.trainId), 'rollbacks');
  writeAtomicJson(join(dir, `${receipt.receiptId}.json`), receipt);
}

export function loadRollbackReceipts(repoRoot: string, trainId: string): ReleaseTrainRollbackReceipt[] {
  const dir = join(trainDir(repoRoot, trainId), 'rollbacks');
  if (!existsSync(dir)) {
    return [];
  }
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return files.map((file) => {
    const raw: unknown = JSON.parse(readFileSync(join(dir, file), 'utf-8'));
    return ReleaseTrainRollbackReceiptSchema.parse(raw);
  });
}

export interface PersistedTrainDispatch {
  runId: string;
  runUrl: string;
  workflow: string;
  repo: string;
  planSha256: string;
  status: string;
  conclusion: string | null;
  headSha?: string;
  createdAt: string;
  updatedAt: string;
}

function dispatchesFilePath(repoRoot: string, trainId: string): string {
  return join(trainDir(repoRoot, trainId), 'dispatches.json');
}

function readDispatchesMap(repoRoot: string, trainId: string): Record<string, PersistedTrainDispatch> {
  const filePath = dispatchesFilePath(repoRoot, trainId);
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, PersistedTrainDispatch>)
      : {};
  } catch {
    return {};
  }
}

export function loadTrainDispatchRecord(
  repoRoot: string,
  trainId: string,
  key: string,
): PersistedTrainDispatch | null {
  const map = readDispatchesMap(repoRoot, trainId);
  return map[key] ?? null;
}

export function saveTrainDispatchRecord(
  repoRoot: string,
  trainId: string,
  key: string,
  record: PersistedTrainDispatch,
): void {
  const map = readDispatchesMap(repoRoot, trainId);
  map[key] = record;
  writeAtomicJson(dispatchesFilePath(repoRoot, trainId), map);
}

export function hasTrainDispatchRecords(repoRoot: string, trainId: string): boolean {
  return Object.keys(readDispatchesMap(repoRoot, trainId)).length > 0;
}

export function getTrainDispatchRepo(repoRoot: string, trainId: string): string | null {
  const repos = new Set(
    Object.values(readDispatchesMap(repoRoot, trainId))
      .map((entry) => entry.repo?.trim())
      .filter((repo): repo is string => Boolean(repo)),
  );
  if (repos.size === 0) {
    return null;
  }
  if (repos.size > 1) {
    throw new ReleaseTrainError(
      'TRAIN_REPO_AMBIGUOUS',
      `Release train "${trainId}" has dispatches targeting multiple repositories: ${Array.from(repos).join(', ')}. Pass --repo explicitly.`,
    );
  }
  return Array.from(repos)[0]!;
}

export function findLatestPromotedTrain(
  repoRoot: string,
  channel: 'canary' | 'stable',
): ReleaseTrainManifest | null {
  const root = trainsRootDir(repoRoot);
  if (!existsSync(root)) {
    return null;
  }
  const candidates: ReleaseTrainManifest[] = [];
  for (const entry of readdirSync(root)) {
    try {
      const manifest = loadTrainManifest(repoRoot, entry);
      if (manifest && manifest.channel === channel && manifest.state === 'promoted') {
        candidates.push(manifest);
      }
    } catch {
      // Skip malformed historical train directories.
    }
  }
  candidates.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return candidates[0] ?? null;
}
