import { KBPlatform } from '@kb-labs/platform-client';

const platform = new KBPlatform({
  endpoint: process.env.KB_GATEWAY_URL ?? 'http://127.0.0.1:4000',
  apiKey: process.env.KB_APP_TOKEN ?? '', // kbl_app_* credential issued in Studio -> Access -> Apps
  defaultTags: { service: 'billing-worker' },
});

export async function summarizeChangelog(diffText: string): Promise<string> {
  const cacheKey = `changelog:${diffText.length}`;
  const cached = await platform.cache.get<string>(cacheKey);
  if (cached) return cached;

  const completion = await platform.llm.complete(
    `Summarize user-facing changes in 3 concise bullet points:\n\n${diffText}`,
    { temperature: 0.2, maxTokens: 400 },
  );

  await platform.cache.set(cacheKey, completion.content, 60_000);
  platform.telemetry.event('changelog.summarized', { chars: diffText.length });
  await platform.telemetry.flush();

  return completion.content;
}
