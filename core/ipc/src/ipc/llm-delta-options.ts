/** Reconstruct the local callback from a serialized tool-call request. */
export function createLLMCallOptions(
  options: unknown,
  signal: AbortSignal,
  push: (message: Record<string, unknown>) => void,
): Record<string, unknown> {
  const values = options && typeof options === 'object' ? options as Record<string, unknown> : {};
  const { streamId, ...providerOptions } = values;
  return {
    ...providerOptions,
    signal,
    ...(typeof streamId === 'string' && streamId.length > 0
      ? { onTextDelta: (chunk: string) => {
        if (!signal.aborted && chunk) { push({ type: 'llm:delta', streamId, chunk }); }
      } }
      : {}),
  };
}
