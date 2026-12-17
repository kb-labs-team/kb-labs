/** Browser-safe descriptions shared by the composer and command clients. */
export interface SlashCommandDescriptor {
  name: string;
  description: string;
  argumentHint?: string;
  kind: 'client' | 'server';
  /** Extensions alias an existing action without adding executable code to the browser. */
  target?: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDescriptor[] = [
  { name: 'compact', description: 'Review a summary of the conversation', argumentHint: '[focus]', kind: 'server' },
  { name: 'context', description: 'Inspect context usage', kind: 'client' },
  { name: 'plan', description: 'Switch to planning mode', kind: 'client' },
  { name: 'execute', description: 'Switch to execution mode', kind: 'client' },
  { name: 'worktree', description: 'Choose a workspace for a new chat', kind: 'client' },
  { name: 'permissions', description: 'Review tool permissions', kind: 'client' },
  { name: 'model', description: 'Choose model settings', kind: 'client' },
  { name: 'skills', description: 'Inspect available skills', kind: 'client' },
  { name: 'branch', description: 'Branch the conversation', kind: 'server' },
  { name: 'help', description: 'List available commands', kind: 'client' },
];

/** Extensions supply descriptors explicitly, keeping registries scoped to their host. */
export function createSlashCommandRegistry(extensions: readonly SlashCommandDescriptor[] = []): SlashCommandDescriptor[] {
  const commands = [...SLASH_COMMANDS];
  const names = new Set(commands.map(command => command.name));
  for (const command of extensions) {
    const target = SLASH_COMMANDS.find(builtin => builtin.name === command.target);
    if (!/^[a-z][a-z0-9-]*$/.test(command.name) || names.has(command.name) ||
        !target || target.kind !== command.kind || !command.description?.trim()) {
      throw new Error('Invalid or duplicate slash command: ' + command.name);
    }
    names.add(command.name);
    commands.push({ ...command });
  }
  return commands;
}

export function resolveSlashCommand(input: string, commands: readonly SlashCommandDescriptor[] = SLASH_COMMANDS):
  { name: string; args: string } | null {
  const parsed = parseSlashCommand(input);
  const command = parsed && commands.find(item => item.name === parsed.name);
  return parsed && command ? { name: command.target ?? command.name, args: parsed.args } : null;
}

export function parseSlashCommand(input: string): { name: string; args: string } | null {
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(input.trim());
  return match ? { name: match[1]!.toLowerCase(), args: (match[2] ?? '').trim() } : null;
}
