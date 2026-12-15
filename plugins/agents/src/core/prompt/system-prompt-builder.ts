import { listSkillSettings } from '../../workspace/project-settings.js';
/**
 * Builds the system prompt for the agent LLM call.
 *
 * Architecture inspired by Claude Code:
 * - Static sections (core rules, workflow) — stable across sessions, cacheable
 * - Semi-static sections (working dir, delegation) — stable within session
 * - Dynamic sections (memory, facts, workspace) — change per iteration
 *
 * Tool descriptions are NOT in the system prompt — they go via API `tools:` parameter.
 * Project instructions (AGENTS.md) loaded conditionally based on task scope.
 */

import * as fs from 'node:fs';
import { collectProjectInstructions, readProjectSkill } from './project-instructions.js';
import * as path from 'node:path';
import type { AgentMemory } from '../../contracts/index.js';
import type { WorkspaceDiscoveryResult } from '../execution/workspace-discovery.js';
import type { PromptSection } from '../planning/context-snapshot.js';

const MAX_INSTRUCTIONS_CHARS = 4_000; // reduced from 12K — AGENTS.md was 6.5K
const INSTRUCTION_FILE_NAMES = ['AGENT.md', 'KB_AGENT.md', '.agent.md', 'CLAUDE.md'];

export interface SystemPromptInput {
  workingDir: string;
  responseMode: 'auto' | 'brief' | 'deep';
  isSubAgent: boolean;
  sessionId?: string;
  sessionRootDir?: string;
  currentTask?: string;
  memory?: AgentMemory;
  workspaceDiscovery?: WorkspaceDiscoveryResult | null;
  factSheetContent?: string;
  archiveSummaryHint?: string;
}

// ═════════════════════════════════════════════════════════════════════════════
// Section cache — static sections computed once per process, reused across calls
// ═════════════════════════════════════════════════════════════════════════════

let _cachedStaticPrompt: string | null = null;

export function clearSystemPromptCache(): void {
  _cachedStaticPrompt = null;
}

// ═════════════════════════════════════════════════════════════════════════════
// Builder
// ═════════════════════════════════════════════════════════════════════════════

export class SystemPromptBuilder {
  async build(input: SystemPromptInput): Promise<string> {
    return (await this.buildWithSources(input)).map(section => section.text).join('\n\n');
  }

  async buildWithSources(input: SystemPromptInput): Promise<PromptSection[]> {
    const sections: PromptSection[] = [];

    // ── STATIC: core rules + workflow (cacheable, ~4K chars) ──
    sections.push({ kind: 'system', name: 'Core instructions', text: getStaticPrompt() });

    // ── SEMI-STATIC: per-session context ──
    sections.push(...buildSessionContext(input));

    // ── DYNAMIC: per-iteration context ──
    sections.push(...await buildDynamicContext(input));

    return sections;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// STATIC SECTION — stable across sessions, computed once
// ═════════════════════════════════════════════════════════════════════════════

function getStaticPrompt(): string {
  if (_cachedStaticPrompt) { return _cachedStaticPrompt; }
  _cachedStaticPrompt = buildStaticPrompt();
  return _cachedStaticPrompt;
}

function buildStaticPrompt(): string {
  return `You are an autonomous software engineering agent. Research, implement and verify tasks end to end.

# Core rules
- NEVER answer from memory as primary evidence. Use memory for continuity and files or tools for evidence.
- Read existing files before editing; prefer fs_replace with a small unique match for existing files and fs_write for new files.
- Use the task's target directory as the base for all file operations.
- Read edits back. For nontrivial changes, run relevant tests or builds and check consuming imports.
- Discover tools with tool_search; matching tools become available on the next request.
- When stuck, change approach. Each iteration must produce new evidence, narrow the problem or report partial results.

# Communication
- For complex tasks, occasionally share a short public update in the same response as a tool call using <progress>Concrete finding and next direction.</progress>.
- Share at most two distinct updates per task, only when useful. Skip updates for simple answers. Never include private reasoning or repeat tool descriptions. Do not request extra turns for updates.
- Match the user's language. Report verification and any blockers.
- Finish with report.`;
}

// ═════════════════════════════════════════════════════════════════════════════
// SEMI-STATIC SECTION — per-session, changes rarely
// ═════════════════════════════════════════════════════════════════════════════

function buildSessionContext(input: SystemPromptInput): PromptSection[] {
  const parts: PromptSection[] = [];
  const system = (text: string) => parts.push({ kind: 'system', name: 'Session context', text });

  // Working directory
  system(`# Working directory\n\`${input.workingDir}\``);

  // Delegation (only for top-level agents)
  if (!input.isSubAgent) {
    system(`# Delegation
For complex multi-part tasks, use tool_search for delegation tools when independent subtasks can run concurrently.`);
  }

  const scoped = collectProjectInstructions(input.workingDir);
  const legacy = scoped.length ? null : loadProjectInstructions(input.workingDir);
  for (const instruction of scoped) {
    parts.push({ kind: 'instructions', name: instruction.path, text: `# Project Instructions (${instruction.path})\n${instruction.content}` });
  }
  if (legacy) { parts.push({ kind: 'instructions', name: 'Project instructions', text: `# Project Instructions\n${legacy.slice(0, MAX_INSTRUCTIONS_CHARS)}` }); }
  const skills = listSkillSettings(input.workingDir, input.sessionRootDir ?? input.workingDir).filter(skill => skill.enabled);
  if (skills.length) {
    const descriptions = skills.map(skill => `- $${skill.name}${skill.description ? `: ${skill.description.slice(0, 240)}` : ''}`).join('\n');
    parts.push({ kind: 'skills', name: 'Available skills', text: `# Project skills\n${descriptions}\nRead the corresponding .agents/skills/<name>/SKILL.md before using a skill.` });
  }
  for (const match of input.currentTask?.matchAll(/\$([a-zA-Z0-9][a-zA-Z0-9_-]*)/g) ?? []) {
    const skill = readProjectSkill(input.workingDir, match[1]!, false, input.sessionRootDir ?? input.workingDir);
    parts.push({ kind: 'skills', name: skill?.path ?? match[1]!,
      text: skill ? `# Project skill (${skill.path})\n${skill.content}` : `# Project skill unavailable\n${match[1]}` });
  }

  // Session continuity hint
  if (input.sessionId) {
    system('# Session continuity\nUse conversation history as primary context. Do not restate long history from memory when already in messages.');
  }

  return parts;
}

// ═════════════════════════════════════════════════════════════════════════════
// DYNAMIC SECTION — per-iteration, changes each LLM call
// ═════════════════════════════════════════════════════════════════════════════

async function buildDynamicContext(input: SystemPromptInput): Promise<PromptSection[]> {
  const parts: PromptSection[] = [];
  const add = (name: string, text: string) => parts.push({ kind: 'system', name, text });

  // Memory context
  if (input.memory) {
    const { text: memCtx, rawContext } = await getMemoryContext(input.memory);
    if (memCtx.trim()) {
      add('Memory context', `# Memory Context\n${memCtx}`);
    }
    const taskCtx = await getOriginalTaskContext(input.memory, input.currentTask, rawContext, memCtx);
    if (taskCtx) { add('Original task constraints', taskCtx); }
  }

  // Fact Sheet (Tier 1: Hot Memory)
  if (input.factSheetContent) {
    add('Accumulated knowledge', `# Accumulated Knowledge\n${input.factSheetContent}`);
  }

  // Archive hint (Tier 2: Cold Storage) — one line, not full content
  if (input.archiveSummaryHint) {
    add('Session runtime guidance', input.archiveSummaryHint);
  }

  // Workspace topology — compact format, only if discovered
  const wsPrompt = buildWorkspaceDiscoveryPrompt(input.workspaceDiscovery);
  if (wsPrompt) {
    add('Workspace discovery', wsPrompt);
  }

  return parts;
}

// ═════════════════════════════════════════════════════════════════════════════
// Helpers (unchanged logic, just organized)
// ═════════════════════════════════════════════════════════════════════════════

export function loadProjectInstructions(workingDir: string): string | null {
  for (const fileName of INSTRUCTION_FILE_NAMES) {
    const filePath = path.join(workingDir, fileName);
    if (fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, 'utf-8').trim();
        if (content.length > 0) { return content; }
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function getMemoryContext(memory: AgentMemory): Promise<{ text: string; rawContext?: string }> {
  try {
    if ('getStructuredContext' in memory && typeof memory.getStructuredContext === 'function') {
      const structured = await memory.getStructuredContext(1500);
      if (structured && typeof structured === 'string' && structured.trim().length > 0) {
        return { text: structured };
      }
    }

    if ('getContext' in memory && typeof memory.getContext === 'function') {
      const context = await memory.getContext(2000);
      if (context && typeof context === 'string' && context.trim().length > 0) {
        return { text: context, rawContext: context };
      }
    }
  } catch {
    // Memory retrieval errors are non-fatal
  }
  return { text: '' };
}

async function getOriginalTaskContext(
  memory: AgentMemory,
  currentTask?: string,
  rawContext?: string,
  injectedContext = ''
): Promise<string | null> {
  try {
    if (!('getContext' in memory) || typeof memory.getContext !== 'function') {
      return null;
    }

    const context = rawContext ?? await memory.getContext(2000);
    if (!context || typeof context !== 'string') {
      return null;
    }

    // Check for target directory constraints
    const dirMatch = context.match(/target\s*(?:dir|directory|path)\s*[:=]\s*(.+)/i);
    const requirements = context.match(/requirements?\s*[:=]\s*(.+)/i);

    if (!dirMatch && !requirements) {
      return null;
    }
    if ((!dirMatch || injectedContext.includes(dirMatch[0])) &&
        (!requirements || injectedContext.includes(requirements[0]))) {
      return null;
    }

    let ctx = '\n\n**⚠️ IMPORTANT CONTEXT — Original User Task:**\n';
    if (dirMatch && !injectedContext.includes(dirMatch[0])) {
      ctx += `- Target directory: ${dirMatch[1]?.trim()}\n`;
    }
    if (requirements && !injectedContext.includes(requirements[0])) {
      ctx += `- Requirements: ${requirements[1]?.trim()}\n`;
    }
    if (currentTask) {
      if (!context.includes(currentTask)) { ctx += `- Current subtask: ${currentTask}\n`; }
    }

    return ctx;
  } catch {
    return null;
  }
}

function buildWorkspaceDiscoveryPrompt(
  discovery: WorkspaceDiscoveryResult | null | undefined
): string | null {
  if (!discovery?.repos?.length) { return null; }

  // Compact format — just repo names and paths, not full descriptions
  const repos = discovery.repos.slice(0, 24);
  const lines = repos.map(r => {
    const pkgCount = r.packages?.length ?? 0;
    return `  ${r.name}: ${r.path}${pkgCount > 0 ? ` (${pkgCount} packages)` : ''}`;
  });

  return `# Workspace (${repos.length} repos)\n${lines.join('\n')}`;
}
