/** Extract the available prefix of a top-level string field from partial JSON in O(N). */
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

  function decodeStringPrefix(startQuote: number): string {
    const parts: string[] = [];
    let i = startQuote + 1;
    let plainStart = i;

    const flushPlain = (end: number) => {
      if (end > plainStart) {
        parts.push(json.slice(plainStart, end));
      }
    };

    while (i < json.length) {
      const ch = json[i]!;
      if (ch === '"') {
        flushPlain(i);
        return parts.join('');
      }
      if (ch !== '\\') {
        i++;
        continue;
      }

      flushPlain(i);
      if (i + 1 >= json.length) {
        return parts.join('');
      }

      const esc = json[i + 1]!;
      switch (esc) {
        case '"': parts.push('"'); i += 2; break;
        case '\\': parts.push('\\'); i += 2; break;
        case '/': parts.push('/'); i += 2; break;
        case 'b': parts.push('\b'); i += 2; break;
        case 'f': parts.push('\f'); i += 2; break;
        case 'n': parts.push('\n'); i += 2; break;
        case 'r': parts.push('\r'); i += 2; break;
        case 't': parts.push('\t'); i += 2; break;
        case 'u': {
          // Wait for a complete \uXXXX sequence (at most 5 trailing chars after `\`).
          if (i + 6 > json.length) {
            return parts.join('');
          }
          const hex = json.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            return parts.join('');
          }
          const code = parseInt(hex, 16);
          // Hold back an incomplete high surrogate split across chunks.
          if (code >= 0xd800 && code <= 0xdbff) {
            if (i + 12 > json.length) {
              const tail = json.slice(i + 6);
              if (tail.length === 0 || '\\u'.startsWith(tail) || /^\\u[0-9a-fA-F]{0,3}$/.test(tail)) {
                return parts.join('');
              }
            }
          }
          parts.push(String.fromCharCode(code));
          i += 6;
          break;
        }
        default:
          return parts.join('');
      }
      plainStart = i;
    }

    flushPlain(json.length);
    return parts.join('');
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
    while (cursor < json.length && /\s/.test(json[cursor] ?? '')) { cursor++; }
    if (depth === 1 && key === field && json[cursor] === ':') {
      cursor++;
      while (cursor < json.length && /\s/.test(json[cursor] ?? '')) { cursor++; }
      if (json[cursor] !== '"') { return ''; }
      return decodeStringPrefix(cursor);
    }
    index = end + 1;
  }
  return '';
}
