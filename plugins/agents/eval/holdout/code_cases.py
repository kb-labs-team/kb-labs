"""Independent maintenance exercises. All source and expectations are local fixtures."""
import json

CASES = {}


def add(key, name, spec, buggy, reference, checks):
    def source(body):
        return f"function {name}{body}\nmodule.exports = {{ {name} }};\n"
    if key == "code1":
        checks[0], checks[3] = checks[3], checks[0]
    public = ("const assert = require('node:assert/strict');\n"
              f"const {{ {name} }} = require('./example.cjs');\n")
    for args, expected in checks[:2]:
        public += f"assert.deepStrictEqual({name}(...{json.dumps(args, ensure_ascii=False)}), {json.dumps(expected, ensure_ascii=False)});\n"
    CASES[key] = dict(target='example.cjs',
                      files={'example.cjs': source(buggy), 'public.cjs': public},
                      turns=[spec], function=name, checks=checks, reference=source(reference))


add('code1', 'settleLedger',
    'Implement settleLedger(entries). Each entry has account (string) and delta (integer). Sum deltas per account in first appearance order. Return {account, balance} objects for nonzero final balances only. Later entries may bring a balance back from zero without changing its original position.',
    '''(entries) {
  const balances = new Map();
  for (const {account, delta} of entries) {
    balances.set(account, (balances.get(account) || 0) + delta);
    if (!balances.get(account)) balances.delete(account);
  }
  return Array.from(balances, ([account,balance]) => ({account,balance}));
}''',
    '''(entries) {
  const balances = new Map();
  for (const {account, delta} of entries)
    balances.set(account, (balances.get(account) ?? 0) + delta);
  return Array.from(balances, ([account,balance]) => ({account,balance}))
    .filter(x => x.balance !== 0);
}''',
    [
        ([[{'account':'a','delta':5},{'account':'a','delta':-2}]], [{'account':'a','balance':3}]),
        ([[{'account':'a','delta':4},{'account':'a','delta':-4}]], []),
        ([[]], []),
        ([[{'account':'a','delta':2},{'account':'b','delta':1},{'account':'a','delta':-2},{'account':'a','delta':3}]], [{'account':'a','balance':3},{'account':'b','balance':1}]),
        ([[{'account':'z','delta':0},{'account':'a','delta':4},{'account':'z','delta':-1}]], [{'account':'z','balance':-1},{'account':'a','balance':4}]),
        ([[{'account':'b','delta':-5},{'account':'a','delta':2},{'account':'b','delta':5}]], [{'account':'a','balance':2}]),
        ([[{'account':'a','delta':-3},{'account':'a','delta':-4}]], [{'account':'a','balance':-7}]),
        ([[{'account':'x','delta':1},{'account':'y','delta':-1}]], [{'account':'x','balance':1},{'account':'y','balance':-1}]),
        ([[{'account':'a','delta':0}]], []),
        ([[{'account':'b','delta':1},{'account':'a','delta':2},{'account':'b','delta':-1},{'account':'c','delta':3},{'account':'b','delta':4}]], [{'account':'b','balance':4},{'account':'a','balance':2},{'account':'c','balance':3}]),
    ])

add('code2', 'allocateStock',
    'Implement allocateStock(stock, orders). stock is an object mapping SKU strings to nonnegative integer quantities. Orders have id and lines, an array of {sku, qty} with positive integer qty. Process orders in input order. An order succeeds if and only if all its lines can be fulfilled, including repeated SKUs combined. An empty order succeeds. Deduct stock only for successful orders. Unknown SKUs have zero stock. Return an array of {id, accepted} in input order.',
    '''(stock, orders) {
  const left = {...stock};
  return orders.map(({id,lines}) => {
    const accepted = lines.every(({sku,qty}) => (left[sku] || 0) >= qty);
    if (accepted) for (const {sku,qty} of lines) left[sku] -= qty;
    return {id,accepted};
  });
}''',
    '''(stock, orders) {
  const left = new Map(Object.entries(stock));
  return orders.map(({id,lines}) => {
    const need = new Map();
    for (const {sku,qty} of lines) need.set(sku, (need.get(sku) ?? 0) + qty);
    const accepted = Array.from(need).every(([sku,qty]) => (left.get(sku) ?? 0) >= qty);
    if (accepted) for (const [sku,qty] of need) left.set(sku, left.get(sku) - qty);
    return {id,accepted};
  });
}''',
    [
        ([{'a':3},[{'id':'1','lines':[{'sku':'a','qty':2}]},{'id':'2','lines':[{'sku':'a','qty':2}]}]], [{'id':'1','accepted':True},{'id':'2','accepted':False}]),
        ([{'a':3},[{'id':'1','lines':[{'sku':'a','qty':2},{'sku':'a','qty':2}]}]], [{'id':'1','accepted':False}]),
        ([{},[]], []),
        ([{},[{'id':'x','lines':[]}]], [{'id':'x','accepted':True}]),
        ([{'a':2,'b':1},[{'id':'x','lines':[{'sku':'a','qty':2},{'sku':'b','qty':2}]},{'id':'y','lines':[{'sku':'a','qty':2}]}]], [{'id':'x','accepted':False},{'id':'y','accepted':True}]),
        ([{'a':4},[{'id':'x','lines':[{'sku':'a','qty':1},{'sku':'a','qty':2}]},{'id':'y','lines':[{'sku':'a','qty':1}]}]], [{'id':'x','accepted':True},{'id':'y','accepted':True}]),
        ([{},[{'id':'x','lines':[{'sku':'missing','qty':1}]}]], [{'id':'x','accepted':False}]),
        ([{'a':0},[{'id':'x','lines':[{'sku':'a','qty':1}]}]], [{'id':'x','accepted':False}]),
        ([{'a':2},[{'id':'x','lines':[{'sku':'a','qty':3}]},{'id':'y','lines':[{'sku':'a','qty':1}]},{'id':'z','lines':[{'sku':'a','qty':1}]}]], [{'id':'x','accepted':False},{'id':'y','accepted':True},{'id':'z','accepted':True}]),
        ([{'a':2,'b':2},[{'id':'x','lines':[{'sku':'a','qty':1},{'sku':'b','qty':2},{'sku':'a','qty':2}]},{'id':'y','lines':[{'sku':'b','qty':2}]}]], [{'id':'x','accepted':False},{'id':'y','accepted':True}]),
    ])

add('code3', 'resolveAliases',
    'Implement resolveAliases(aliases, names). aliases maps strings to strings, and names is an array of strings. Follow aliases transitively until a name has no mapping. Return the terminal name for each input, or null if its chain enters a cycle, including self cycles. Only own keys of aliases are mappings. Inputs may contain names that are not aliases.',
    '''(aliases, names) {
  return names.map(name => Object.hasOwn(aliases, name) ? aliases[name] : name);
}''',
    '''(aliases, names) {
  return names.map(name => {
    const seen = new Set();
    while (Object.hasOwn(aliases, name)) {
      if (seen.has(name)) return null;
      seen.add(name);
      name = aliases[name];
    }
    return name;
  });
}''',
    [
        ([{'a':'b','b':'c'},['a','b','x']], ['c','c','x']),
        ([{'a':'b','b':'a'},['a','b']], [None,None]),
        ([{},[]], []),
        ([{'a':'a'},['a','z']], [None,'z']),
        ([{'a':'b','b':'c','c':'b','d':'end'},['a','d','c']], [None,'end',None]),
        ([{'a':'','':'end'},['a','']], ['end','end']),
        ([{},['toString','constructor']], ['toString','constructor']),
        ([{'a':'b','b':'c'},['a','a','c']], ['c','c','c']),
        ([{'x':'y','y':'z','z':'w'},['x']], ['w']),
        ([{'a':'b','b':'b','c':'a'},['c','b','other']], [None,None,'other']),
    ])

add('code4', 'compactRevisions',
    'Implement compactRevisions(records). Each record has key (string), revision (nonnegative integer), deleted (boolean), and value (string). Select the highest revision per key, with the last input winning ties. Omit keys whose selected record is deleted. Return {key, value} objects ordered by first appearance of the key, even if its first record was deleted.',
    '''(records) {
  const selected = new Map();
  for (const r of records) {
    const old = selected.get(r.key);
    if (!old || r.revision > old.revision) selected.set(r.key, r);
  }
  return Array.from(selected.values()).filter(r => !r.deleted).map(({key,value}) => ({key,value}));
}''',
    '''(records) {
  const selected = new Map();
  for (const r of records) {
    const old = selected.get(r.key);
    if (!old || r.revision >= old.revision) selected.set(r.key, r);
  }
  return Array.from(selected.values()).filter(r => !r.deleted).map(({key,value}) => ({key,value}));
}''',
    [
        ([[{'key':'a','revision':1,'deleted':False,'value':'old'},{'key':'a','revision':2,'deleted':False,'value':'new'}]], [{'key':'a','value':'new'}]),
        ([[{'key':'a','revision':1,'deleted':False,'value':'x'},{'key':'a','revision':1,'deleted':True,'value':''}]], []),
        ([[]], []),
        ([[{'key':'a','revision':4,'deleted':True,'value':''},{'key':'b','revision':1,'deleted':False,'value':'b'},{'key':'a','revision':5,'deleted':False,'value':'a'}]], [{'key':'a','value':'a'},{'key':'b','value':'b'}]),
        ([[{'key':'a','revision':3,'deleted':False,'value':'keep'},{'key':'a','revision':2,'deleted':True,'value':''}]], [{'key':'a','value':'keep'}]),
        ([[{'key':'a','revision':0,'deleted':True,'value':''},{'key':'a','revision':0,'deleted':False,'value':'revive'}]], [{'key':'a','value':'revive'}]),
        ([[{'key':'b','revision':2,'deleted':False,'value':''}]], [{'key':'b','value':''}]),
        ([[{'key':'x','revision':2,'deleted':False,'value':'1'},{'key':'x','revision':2,'deleted':False,'value':'2'},{'key':'x','revision':1,'deleted':False,'value':'3'}]], [{'key':'x','value':'2'}]),
        ([[{'key':'z','revision':1,'deleted':True,'value':''},{'key':'a','revision':1,'deleted':False,'value':'a'}]], [{'key':'a','value':'a'}]),
        ([[{'key':'a','revision':2,'deleted':False,'value':'a'},{'key':'b','revision':2,'deleted':False,'value':'b'},{'key':'a','revision':3,'deleted':True,'value':''},{'key':'b','revision':2,'deleted':False,'value':'B'}]], [{'key':'b','value':'B'}]),
    ])

add('code5', 'expandRuns',
    'Implement expandRuns(runs, offset, limit). Runs are {value, count} with string value and nonnegative integer count. Conceptually repeat each value count times and concatenate in order. Return the array slice starting at zero-based offset with at most limit items. offset and limit are nonnegative integers. Counts may be large, so avoid constructing the entire expanded array.',
    '''(runs, offset, limit) {
  const out = [];
  for (const {value,count} of runs) {
    for (let i=0; i<count && out.length<limit; i++) out.push(value);
  }
  return out;
}''',
    '''(runs, offset, limit) {
  const out = [];
  for (const {value,count} of runs) {
    if (out.length === limit) break;
    const skip = Math.min(offset, count);
    offset -= skip;
    const take = Math.min(count - skip, limit - out.length);
    for (let i=0; i<take; i++) out.push(value);
  }
  return out;
}''',
    [
        ([[{'value':'a','count':3},{'value':'b','count':2}],2,3], ['a','b','b']),
        ([[{'value':'a','count':2}],1,4], ['a']),
        ([[],0,3], []),
        ([[{'value':'a','count':2},{'value':'b','count':3}],2,2], ['b','b']),
        ([[{'value':'a','count':0},{'value':'b','count':2}],0,1], ['b']),
        ([[{'value':'a','count':1000000000},{'value':'b','count':2}],1000000001,2], ['b']),
        ([[{'value':'a','count':3}],0,0], []),
        ([[{'value':'a','count':2}],9,2], []),
        ([[{'value':'a','count':2},{'value':'b','count':2},{'value':'c','count':2}],3,2], ['b','c']),
        ([[{'value':'x','count':0},{'value':'x','count':1},{'value':'y','count':0},{'value':'x','count':2}],1,3], ['x','x']),
    ])

add('code6', 'mergePages',
    'Implement mergePages(pages). Each page is an array of items {id, version, label}. Versions are nonnegative integers. Return one item per id in first appearance order, selecting the greatest version. When versions tie, select the last occurrence. Return objects with exactly id, version and label. Empty pages are allowed.',
    '''(pages) {
  const items = new Map();
  for (const page of pages) for (const item of page) items.set(item.id, {...item});
  return Array.from(items.values());
}''',
    '''(pages) {
  const items = new Map();
  for (const page of pages) for (const {id,version,label} of page) {
    const old = items.get(id);
    if (!old || version >= old.version) items.set(id, {id,version,label});
  }
  return Array.from(items.values());
}''',
    [
        ([[[{'id':'a','version':2,'label':'new'}],[{'id':'a','version':1,'label':'old'}]]], [{'id':'a','version':2,'label':'new'}]),
        ([[[{'id':'a','version':1,'label':'old'},{'id':'a','version':1,'label':'new'}]]], [{'id':'a','version':1,'label':'new'}]),
        ([[]], []),
        ([[[],[{'id':'b','version':0,'label':''},{'id':'a','version':2,'label':'a'}],[{'id':'b','version':1,'label':'B'}]]], [{'id':'b','version':1,'label':'B'},{'id':'a','version':2,'label':'a'}]),
        ([[[{'id':'a','version':4,'label':'A'}],[],[{'id':'a','version':3,'label':'B'},{'id':'a','version':4,'label':'C'}]]], [{'id':'a','version':4,'label':'C'}]),
        ([[[{'id':'a','version':0,'label':'a'},{'id':'b','version':0,'label':'b'}]]], [{'id':'a','version':0,'label':'a'},{'id':'b','version':0,'label':'b'}]),
        ([[[],[]]], []),
        ([[[{'id':'z','version':9,'label':'z'}],[{'id':'x','version':1,'label':'x'},{'id':'z','version':2,'label':'old'}]]], [{'id':'z','version':9,'label':'z'},{'id':'x','version':1,'label':'x'}]),
        ([[[{'id':'a','version':0,'label':'first'}],[{'id':'a','version':0,'label':''}]]], [{'id':'a','version':0,'label':''}]),
        ([[[{'id':'x','version':2,'label':'x2'},{'id':'y','version':3,'label':'y3'}],[{'id':'x','version':3,'label':'x3'},{'id':'y','version':1,'label':'y1'}]]], [{'id':'x','version':3,'label':'x3'},{'id':'y','version':3,'label':'y3'}]),
    ])
