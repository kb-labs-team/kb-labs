"""Parity fixtures for independent JavaScript maintenance tasks."""
import json

CASES = {}


def add(key, name, spec, buggy, reference, checks):
    def source(body):
        return f"function {name}{body}\nmodule.exports = {{ {name} }};\n"

    public = ("const assert = require('node:assert/strict');\n"
              f"const {{ {name} }} = require('./example.cjs');\n")
    for args, expected in checks[:2]:
        public += (f"assert.deepStrictEqual({name}(...{json.dumps(args, ensure_ascii=False)}), "
                   f"{json.dumps(expected, ensure_ascii=False)});\n")
    CASES[key] = dict(target='example.cjs', function=name, turns=[spec],
                      files={'example.cjs': source(buggy), 'public.cjs': public},
                      checks=checks, reference=source(reference))


add('code1', 'parseDuration',
    'Implement parseDuration(text). Accept exactly one or more adjacent segments, each an unsigned decimal integer followed by h, m or s. Units must appear at most once each in strictly descending order h, m, s. Leading zeros are allowed. Return total seconds, or null for any invalid input including whitespace or empty text. Inputs are strings and valid totals fit safe integers.',
    """(text) {
  const match = /^(\\d+)([hms])$/.exec(text);
  return match ? Number(match[1]) * ({h:3600,m:60,s:1})[match[2]] : null;
}""",
    """(text) {
  if (!text.length) return null;
  let pos = 0, last = 4, total = 0;
  while (pos < text.length) {
    const m = /^(\\d+)([hms])/.exec(text.slice(pos));
    if (!m) return null;
    const rank = {h:3,m:2,s:1}[m[2]];
    if (rank >= last) return null;
    last = rank;
    total += Number(m[1]) * {h:3600,m:60,s:1}[m[2]];
    pos += m[0].length;
  }
  return total;
}""",
    [
        (['1h2m'], 3720),
        (['2m1h'], None),
        ([''], None),
        (['0s'], 0),
        (['001h03s'], 3603),
        (['1m2m'], None),
        ([' 1s'], None),
        (['1s\n'], None),
        (['1h2m3s'], 3723),
        (['1.5h'], None),
    ])

add('code2', 'wrapWords',
    'Implement wrapWords(words, width). Words are nonempty strings of ASCII letters; width is a positive integer. Greedily pack words into lines with one space between words, never exceeding width when a line contains multiple words. A word longer than width occupies a line by itself without splitting. Return an array of line strings; empty input gives an empty array.',
    """(words, width) {
  const lines = [];
  for (const word of words) {
    if (lines.length && lines[lines.length-1].length + word.length <= width)
      lines[lines.length-1] += ' ' + word;
    else lines.push(word);
  }
  return lines;
}""",
    """(words, width) {
  const lines = [];
  for (const word of words) {
    const i = lines.length - 1;
    if (i >= 0 && lines[i].length + 1 + word.length <= width) lines[i] += ' ' + word;
    else lines.push(word);
  }
  return lines;
}""",
    [
        ([['ab','cd'], 4], ['ab','cd']),
        ([['a','b','c'], 3], ['a b','c']),
        ([[], 5], []),
        ([['longword','a','b'], 3], ['longword','a b']),
        ([['ab','c'], 4], ['ab c']),
        ([['abc'], 1], ['abc']),
        ([['a','b','c'], 1], ['a','b','c']),
        ([['one','two','six'], 7], ['one two','six']),
        ([['a','bc','d'], 5], ['a bc','d']),
        ([['a','a','a','a'], 7], ['a a a a']),
    ])

add('code3', 'allocatePercent',
    'Implement allocatePercent(weights). Weights are nonnegative integers with small enough sums and products for exact integer arithmetic in JavaScript. Return integer percentages summing to 100 for positive total weight. First take the floor of each exact percentage, then distribute remaining points one each in descending order of fractional remainder, breaking ties by lower input index. If total is zero return an array of zeros of the same length.',
    """(weights) {
  const total = weights.reduce((a,b) => a+b, 0);
  return weights.map(w => total ? Math.round(w*100/total) : 0);
}""",
    """(weights) {
  const total = weights.reduce((a,b) => a+b, 0);
  if (!total) return weights.map(() => 0);
  const out = weights.map(w => Math.floor(w*100/total));
  const order = weights.map((w,i) => ({i, r:(w*100)%total}))
    .sort((a,b) => b.r-a.r || a.i-b.i);
  const left = 100-out.reduce((a,b) => a+b, 0);
  for (let j=0; j<left; j++) out[order[j].i]++;
  return out;
}""",
    [
        ([[1,1,1]], [34,33,33]),
        ([[1,1,4]], [17,17,66]),
        ([[]], []),
        ([[0,0]], [0,0]),
        ([[1]], [100]),
        ([[2,3]], [40,60]),
        ([[1,1,1,1,1,1]], [17,17,17,17,16,16]),
        ([[0,7,0]], [0,100,0]),
        ([[1,2,4]], [14,29,57]),
        ([[5,2,3,7]], [29,12,18,41]),
    ])

add('code4', 'scanColumns',
    'Implement scanColumns(rows, column). Rows are arrays of strings of possibly different lengths. column is a nonnegative integer index. Return {present, missing, values} where present counts rows with an element at column (including empty strings), missing counts other rows, and values lists distinct present strings in first appearance order. Rows are dense arrays.',
    """(rows, column) {
  const values = rows.map(r => r[column]).filter(Boolean);
  return {present:values.length, missing:rows.length-values.length, values:[...new Set(values)]};
}""",
    """(rows, column) {
  let present = 0;
  const seen = new Set();
  for (const row of rows) {
    if (column < row.length) {
      present++;
      seen.add(row[column]);
    }
  }
  return {present, missing:rows.length-present, values:[...seen]};
}""",
    [
        ([[['a',''],['b'],['c','x']], 1], {'present':2,'missing':1,'values':['','x']}),
        ([[['a'],['a'],['b']], 0], {'present':3,'missing':0,'values':['a','b']}),
        ([[], 0], {'present':0,'missing':0,'values':[]}),
        ([[[],[]], 0], {'present':0,'missing':2,'values':[]}),
        ([[[''],['']], 0], {'present':2,'missing':0,'values':['']}),
        ([[['x','z'],['y','a'],['z','z']], 1], {'present':3,'missing':0,'values':['z','a']}),
        ([[['x']], 3], {'present':0,'missing':1,'values':[]}),
        ([[['0'],['false'],['0']], 0], {'present':3,'missing':0,'values':['0','false']}),
        ([[['a','b','c'],[],['x']], 2], {'present':1,'missing':2,'values':['c']}),
        ([[['b'],['a'],['b'],['']], 0], {'present':4,'missing':0,'values':['b','a','']}),
    ])

add('code5', 'applyEdits',
    'Implement applyEdits(text, edits). Text contains ASCII characters. Each edit is {at, remove, insert}, with nonnegative integer at and remove and ASCII insert string. Apply edits sequentially to the current text. Clamp at to current length, and remove at most the remaining characters from that position. Insert the supplied string at that position after removal. Return final text.',
    """(text, edits) {
  for (const e of [...edits].reverse()) text = text.slice(0,e.at) + e.insert + text.slice(e.at+e.remove);
  return text;
}""",
    """(text, edits) {
  for (const e of edits) {
    const at = Math.min(e.at, text.length);
    text = text.slice(0,at) + e.insert + text.slice(at+e.remove);
  }
  return text;
}""",
    [
        (['abc',[{'at':8,'remove':1,'insert':'X'}]], 'abcX'),
        (['abc',[{'at':5,'remove':0,'insert':'X'},{'at':4,'remove':0,'insert':'Y'}]], 'abcXY'),
        (['',[]], ''),
        (['abc',[{'at':1,'remove':1,'insert':'Z'}]], 'aZc'),
        (['abc',[{'at':1,'remove':99,'insert':''}]], 'a'),
        (['abc',[{'at':0,'remove':3,'insert':''}]], ''),
        (['ab',[{'at':0,'remove':0,'insert':'X'},{'at':1,'remove':1,'insert':'Y'}]], 'XYb'),
        (['',[{'at':9,'remove':9,'insert':'abc'}]], 'abc'),
        (['abc',[{'at':3,'remove':4,'insert':'!'}]], 'abc!'),
        (['abcd',[{'at':2,'remove':1,'insert':'XY'},{'at':3,'remove':2,'insert':'!'}]], 'abX!'),
    ])

add('code6', 'selectFallback',
    'Implement selectFallback(routes, path). Routes are objects {prefix, target} with prefix either / or an absolute path of nonempty lowercase ASCII segments separated by / and no trailing slash; target is a string. Path follows the same format. A route matches if prefix is /, equals path, or path starts with prefix followed by /. Select the longest matching prefix, breaking equal-length ties by the last route in input order. Return its target, or null if no route matches.',
    """(routes, path) {
  const hit = routes.filter(r => path.startsWith(r.prefix)).sort((a,b) => b.prefix.length-a.prefix.length)[0];
  return hit ? hit.target : null;
}""",
    """(routes, path) {
  let best = null;
  for (const route of routes) {
    const p = route.prefix;
    const matches = p === '/' || path === p || path.startsWith(p + '/');
    if (matches && (!best || p.length >= best.prefix.length)) best = route;
  }
  return best ? best.target : null;
}""",
    [
        ([[{'prefix':'/a','target':'a'},{'prefix':'/ab','target':'ab'}], '/abc'], None),
        ([[{'prefix':'/a','target':'old'},{'prefix':'/a','target':'new'}], '/a/b'], 'new'),
        ([[], '/'], None),
        ([[{'prefix':'/','target':'root'}], '/a'], 'root'),
        ([[{'prefix':'/','target':'root'},{'prefix':'/a','target':'a'}], '/a/b'], 'a'),
        ([[{'prefix':'/a/b','target':'b'},{'prefix':'/a','target':'a'}], '/a/b/c'], 'b'),
        ([[{'prefix':'/a/b','target':'b'}], '/a/b'], 'b'),
        ([[{'prefix':'/a/b','target':'b'}], '/a/bc'], None),
        ([[{'prefix':'/','target':''}], '/'], ''),
        ([[{'prefix':'/','target':'one'},{'prefix':'/','target':'two'}], '/'], 'two'),
    ])
