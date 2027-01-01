export const DEFAULT_TOOL_PREVIEW = 8_000;

/** Keep the command context and final diagnostic. Budget includes the omission marker. */
export function toolPreview(text: string, limit = DEFAULT_TOOL_PREVIEW): string {
  if (text.length <= limit) {return text;}
  const marker = `\n[TRUNCATED: middle omitted from ${text.length} characters]\n`;
  if (limit <= marker.length) {return marker.slice(0, Math.max(0, limit));}
  const available = limit - marker.length;
  let head = Math.ceil(available / 2);
  let tail = text.length - (available - head);
  // JavaScript offsets count UTF-16 code units. Move a cut out of a surrogate pair.
  if (/[\uDC00-\uDFFF]/.test(text[head]!)) { head--; }
  if (tail < text.length && /[\uDC00-\uDFFF]/.test(text[tail]!)) { tail++; }
  return text.slice(0, head) + marker + text.slice(tail);
}
