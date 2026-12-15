/** Extract the available prefix of a top-level string field from partial JSON. */
export function partialToolText(json: string, field: string): string {
  let depth = 0;
  let index = 0;
  function stringEnd(start: number): number {
    for (let i = start + 1; i < json.length; i++) {
      if (json[i] === '\\') { i++; continue; }
      if (json[i] === '"') { return i; }
    }
    return -1;
  }
  while (index < json.length) {
    const char = json[index];
    if (char === '{' || char === '[') { depth++; index++; continue; }
    if (char === '}' || char === ']') { depth--; index++; continue; }
    if (char !== '"') { index++; continue; }
    const end = stringEnd(index);
    if (end < 0) { return ''; }
    let key: unknown;
    try { key = JSON.parse(json.slice(index, end + 1)); } catch { return ''; }
    let cursor = end + 1;
    while (/\s/.test(json[cursor] ?? '') && cursor < json.length) { cursor++; }
    if (depth === 1 && key === field && json[cursor] === ':') {
      cursor++;
      while (/\s/.test(json[cursor] ?? '') && cursor < json.length) { cursor++; }
      if (json[cursor] !== '"') { return ''; }
      const finish = stringEnd(cursor);
      const limit = finish < 0 ? json.length : finish;
      // A stream may split an escape sequence across chunks.
      for (let stop = limit; stop >= cursor + 1; stop--) {
        try { return JSON.parse('"' + json.slice(cursor + 1, stop) + '"') as string; } catch { /* incomplete escape */ }
      }
      return '';
    }
    index = end + 1;
  }
  return '';
}
