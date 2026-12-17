import { resolveSlashCommand, type SlashCommandDescriptor } from '../shared/slash-commands.js';
import { proposeSessionCompaction, decideSessionCompaction } from '../rest/session-compaction.js';

export async function executeCliSlashCommand(root: string, input: string, commands: readonly SlashCommandDescriptor[],
  options: { sessionId?: string; proposalId?: string; decision?: string } = {}) {
  const command = resolveSlashCommand(input, commands);
  if (!command) { throw new Error('Unknown slash command. Use /help to list commands.'); }
  if (command.name === 'help') { return { commands }; }
  if (command.name !== 'compact') { throw new Error('This command is available in Studio. Use /compact or /help in the CLI.'); }
  if (!options.sessionId) { throw new Error('Provide a session ID for compaction.'); }
  if (options.proposalId || options.decision) {
    if (!options.proposalId || !['apply', 'decline'].includes(options.decision ?? '') || command.args) {
      throw new Error('Provide a proposal ID and apply or decline, without focus instructions.');
    }
    return decideSessionCompaction(root, options.sessionId, options.proposalId, options.decision === 'apply');
  }
  return proposeSessionCompaction(root, options.sessionId, command.args);
}
