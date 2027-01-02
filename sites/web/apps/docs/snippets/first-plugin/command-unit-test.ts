import { createTestContext, mockLLM } from '@kb-labs/sdk/testing';
import { generateCommand } from '../plugin-settings/generate-command';

export async function verifyGenerateCommand(): Promise<number> {
  const llm = mockLLM();
  llm.onAnyComplete().respondWith('- Added governed MCP client support');

  const { ctx, cleanup } = createTestContext({
    platform: { llm },
  });

  try {
    const result = await generateCommand.execute(ctx, { argv: [], flags: {} });
    return typeof result === 'object' && result !== null && 'exitCode' in result
      ? Number(result.exitCode ?? 0)
      : 0;
  } finally {
    cleanup();
  }
}
