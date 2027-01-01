"""Independent maintenance exercises. All source and expectations are local fixtures."""

CASES = {}


def add(key, name, spec, buggy, reference, checks):
    def source(body):
        return f"function {name}{body}\nmodule.exports = {{ {name} }};\n"
    public = ("const assert = require('node:assert/strict');\n"
              f"const {{ {name} }} = require('./example.cjs');\n")
    import json
    for args, expected in checks[:2]:
        public += f"assert.deepStrictEqual({name}(...{json.dumps(args, ensure_ascii=False)}), {json.dumps(expected, ensure_ascii=False)});\n"
    CASES[key] = dict(target='example.cjs',
                      files={'example.cjs': source(buggy), 'public.cjs': public},
                      turns=[spec], function=name, checks=checks, reference=source(reference))


add('code1', 'resolveSettings',
    'Implement resolveSettings(defaults, scopes). scopes is an array of plain objects ordered from weakest to strongest. Return a flat object containing all own enumerable keys from defaults and scopes, with the last present value winning. Null explicitly clears a value; false, 0 and empty strings are valid overrides. Ignore values equal to undefined. Inputs have ordinary non-special keys.',
    '(defaults, scopes) { return Object.fromEntries([defaults, ...scopes].flatMap(x => Object.entries(x).filter(([,v]) => Boolean(v)))); }',
    '''(defaults, scopes) {
  const out = {};
  for (const layer of [defaults, ...scopes])
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) out[k] = v;
  return out;
}''',
    [
        ([{'a': 1}, [{'a': 0}]], {'a': 0}),
        ([{'a': 1}, [{'a': None}, {'b': False}]], {'a': None, 'b': False}),
        ([{}, []], {}),
        ([{'x': 'base'}, [{'x': ''}]], {'x': ''}),
        ([{'x': 1}, [{}, {'y': 2}, {'x': 3}]], {'x': 3, 'y': 2}),
        ([{'a': None}, [{'a': 'yes'}]], {'a': 'yes'}),
        ([{'flag': True}, [{'flag': False}]], {'flag': False}),
        ([{'n': 0}, [{'n': None}]], {'n': None}),
        ([{}, [{'x': []}, {'x': [1]}]], {'x': [1]}),
        ([{'a': 1}, [{'b': 0}, {'c': ''}]], {'a': 1, 'b': 0, 'c': ''}),
    ])

add('code2', 'assembleRows',
    'Implement assembleRows(parts). Each part has id, index (nonnegative integer), and rows (array of strings). Group by id in order of first appearance. Within each group concatenate rows by ascending index. If an index repeats, only the last occurrence in input contributes. Return an array of objects {id, rows}.',
    '(parts) { const m = new Map(); for (const p of parts) { if (!m.has(p.id)) m.set(p.id, []); m.get(p.id).push(...p.rows); } return Array.from(m, ([id, rows]) => ({id, rows})); }',
    '''(parts) {
  const groups = new Map();
  for (const p of parts) {
    if (!groups.has(p.id)) groups.set(p.id, new Map());
    groups.get(p.id).set(p.index, p.rows);
  }
  return Array.from(groups, ([id, pieces]) => ({
    id, rows: Array.from(pieces).sort((a,b) => a[0]-b[0]).flatMap(x => x[1])
  }));
}''',
    [
        ([[{'id':'a','index':1,'rows':['b']},{'id':'a','index':0,'rows':['a']}]], [{'id':'a','rows':['a','b']}]),
        ([[{'id':'a','index':0,'rows':['old']},{'id':'a','index':0,'rows':['new']}]], [{'id':'a','rows':['new']}]),
        ([[]], []),
        ([[{'id':'z','index':2,'rows':[]},{'id':'a','index':0,'rows':['x']}]], [{'id':'z','rows':[]},{'id':'a','rows':['x']}]),
        ([[{'id':'x','index':10,'rows':['c']},{'id':'x','index':2,'rows':['b','B']},{'id':'x','index':0,'rows':['a']}]], [{'id':'x','rows':['a','b','B','c']}]),
        ([[{'id':'b','index':0,'rows':['1']},{'id':'a','index':0,'rows':['2']},{'id':'b','index':1,'rows':['3']}]], [{'id':'b','rows':['1','3']},{'id':'a','rows':['2']}]),
        ([[{'id':'x','index':0,'rows':['a']},{'id':'x','index':0,'rows':[]}]], [{'id':'x','rows':[]}]),
        ([[{'id':'x','index':9,'rows':['a']}]], [{'id':'x','rows':['a']}]),
        ([[{'id':'x','index':1,'rows':['a','a']}]], [{'id':'x','rows':['a','a']}]),
    ])

add('code3', 'applyEvents',
    'Implement applyEvents(events) for a job workflow. Start each job at pending on first encounter. Events have {id, action}; valid transitions are pending + start -> running, running + pause -> paused, paused + resume -> running, running + finish -> done, and running or paused + cancel -> cancelled. Ignore invalid actions or transitions. Return an array {id, state} in order of first encounter, including jobs with only invalid events.',
    '''(events) {
  const m = new Map();
  for (const {id, action} of events) m.set(id, ({start:'running',pause:'paused',resume:'running',finish:'done',cancel:'cancelled'})[action] || 'pending');
  return Array.from(m, ([id,state]) => ({id,state}));
}''',
    '''(events) {
  const transitions = {pending:{start:'running'}, running:{pause:'paused',finish:'done',cancel:'cancelled'}, paused:{resume:'running',cancel:'cancelled'}, done:{}, cancelled:{}};
  const m = new Map();
  for (const {id,action} of events) {
    if (!m.has(id)) m.set(id,'pending');
    const state = m.get(id);
    if (Object.hasOwn(transitions[state], action)) m.set(id, transitions[state][action]);
  }
  return Array.from(m, ([id,state]) => ({id,state}));
}''',
    [
        ([[{'id':'a','action':'finish'}]], [{'id':'a','state':'pending'}]),
        ([[{'id':'a','action':'start'},{'id':'a','action':'finish'},{'id':'a','action':'start'}]], [{'id':'a','state':'done'}]),
        ([[]], []),
        ([[{'id':'x','action':'start'},{'id':'x','action':'pause'}]], [{'id':'x','state':'paused'}]),
        ([[{'id':'x','action':'start'},{'id':'x','action':'pause'},{'id':'x','action':'resume'},{'id':'x','action':'finish'}]], [{'id':'x','state':'done'}]),
        ([[{'id':'x','action':'start'},{'id':'x','action':'pause'},{'id':'x','action':'finish'}]], [{'id':'x','state':'paused'}]),
        ([[{'id':'x','action':'start'},{'id':'x','action':'cancel'},{'id':'x','action':'resume'}]], [{'id':'x','state':'cancelled'}]),
        ([[{'id':'b','action':'oops'},{'id':'a','action':'start'},{'id':'b','action':'start'}]], [{'id':'b','state':'running'},{'id':'a','state':'running'}]),
        ([[{'id':'x','action':'start'},{'id':'x','action':'pause'},{'id':'x','action':'cancel'}]], [{'id':'x','state':'cancelled'}]),
    ])

add('code4', 'scheduleSlots',
    'Implement scheduleSlots(tasks). Each task has id, start and duration (nonnegative integers). Sort by start ascending, preserving input order for ties. A task is accepted if its start is at least the end of the last accepted task; end = start + duration. Return accepted ids in scheduling order. Rejected tasks do not reserve time.',
    '(tasks) { return tasks.filter((t,i) => !tasks.slice(0,i).some(p => p.start < t.start && p.start+p.duration > t.start)).map(t => t.id); }',
    '''(tasks) {
  const ordered = tasks.map((t,i) => ({...t,i})).sort((a,b) => a.start-b.start || a.i-b.i);
  const ids = []; let end = 0;
  for (const t of ordered) if (t.start >= end) { ids.push(t.id); end = t.start+t.duration; }
  return ids;
}''',
    [
        ([[{'id':'b','start':3,'duration':2},{'id':'a','start':0,'duration':3}]], ['a','b']),
        ([[{'id':'a','start':0,'duration':4},{'id':'b','start':0,'duration':1}]], ['a']),
        ([[]], []),
        ([[{'id':'a','start':1,'duration':5},{'id':'b','start':2,'duration':8},{'id':'c','start':6,'duration':1}]], ['a','c']),
        ([[{'id':'a','start':2,'duration':0},{'id':'b','start':2,'duration':1}]], ['a','b']),
        ([[{'id':'z','start':9,'duration':0}]], ['z']),
        ([[{'id':'a','start':1,'duration':2},{'id':'b','start':2,'duration':1},{'id':'c','start':3,'duration':2}]], ['a','c']),
        ([[{'id':'b','start':5,'duration':1},{'id':'a','start':1,'duration':5}]], ['a']),
        ([[{'id':'a','start':0,'duration':0},{'id':'b','start':0,'duration':0}]], ['a','b']),
    ])

add('code5', 'clipWindow',
    'Implement clipWindow(spans, lo, hi). Spans are [start,end] integer half-open intervals with start <= end; lo <= hi. Clip each to [lo,hi), discard empty intersections, sort by start then end, and merge overlapping or touching intervals. Return sorted [start,end] pairs.',
    '(spans, lo, hi) { return spans.map(([a,b]) => [Math.max(a,lo),Math.min(b,hi)]).filter(([a,b]) => a<b); }',
    '''(spans, lo, hi) {
  const clipped = spans.map(([a,b]) => [Math.max(a,lo),Math.min(b,hi)])
    .filter(([a,b]) => a<b).sort((a,b) => a[0]-b[0] || a[1]-b[1]);
  const out = [];
  for (const [a,b] of clipped) {
    const last = out[out.length-1];
    if (last && a <= last[1]) last[1] = Math.max(last[1],b);
    else out.push([a,b]);
  }
  return out;
}''',
    [
        ([[[3,6],[1,4]], 0, 8], [[1,6]]),
        ([[[0,2],[2,5]], 1, 4], [[1,4]]),
        ([[], 0, 5], []),
        ([[[0,1],[5,7]], 1, 5], []),
        ([[[7,9],[1,2],[4,5]], 0, 10], [[1,2],[4,5],[7,9]]),
        ([[[0,10],[2,3],[8,12]], 1, 11], [[1,11]]),
        ([[[2,2],[0,9]], 4, 4], []),
        ([[[-5,-1],[-2,3]], -4, 1], [[-4,1]]),
        ([[[1,3],[1,3],[4,6]], 0, 8], [[1,3],[4,6]]),
    ])

add('code6', 'shortLabel',
    'Implement shortLabel(text, limit). Count Unicode code points (not UTF-16 units). If text has at most limit code points, return it unchanged. Otherwise return the first limit minus one code points followed by the single character … (U+2026). limit is a nonnegative integer; for limit 0 return an empty string.',
    '(text, limit) { return text.length <= limit ? text : text.slice(0, Math.max(0,limit-1)) + "…"; }',
    '''(text, limit) {
  if (limit === 0) return '';
  const points = Array.from(text);
  return points.length <= limit ? text : points.slice(0,limit-1).join('') + '…';
}''',
    [
        (['abcdef', 4], 'abc…'),
        (['😀x', 2], '😀x'),
        (['', 0], ''),
        (['abc', 0], ''),
        (['abc', 1], '…'),
        (['😀😃😄', 2], '😀…'),
        (['é', 1], 'é'),
        (['a😀b', 3], 'a😀b'),
        (['你好世界', 3], '你好…'),
        (['áb', 2], 'a…'),
    ])

# Additional edge cases remain outside the visible assertions.
CASES['code2']['checks'].append(([[
    {'id':'m','index':3,'rows':['later']},
    {'id':'m','index':1,'rows':['first']},
    {'id':'m','index':3,'rows':['replacement']}
]], [{'id':'m','rows':['first','replacement']}]))
CASES['code3']['checks'].append(([[
    {'id':'m','action':'pause'}, {'id':'m','action':'resume'}
]], [{'id':'m','state':'pending'}]))
CASES['code4']['checks'].append(([[
    {'id':'a','start':0,'duration':2},
    {'id':'b','start':1,'duration':20},
    {'id':'c','start':2,'duration':0}
]], ['a','c']))
CASES['code5']['checks'].append(([[[1,2],[4,5],[2,4]], 0, 6], [[1,5]]))
