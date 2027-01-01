"""Offline controls. No model or product invocation."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from evaluate import CASES, FAMILIES, command, prompt
from suite import assess, check_js, PUBLIC, MARKER, tested_after_edit


class Controls(unittest.TestCase):
    def test_exact_fixtures(self):
        self.assertEqual(set(CASES), {f + str(i) for f in FAMILIES for i in range(1,7)})
        for name,c in CASES.items():
            with tempfile.TemporaryDirectory() as d:
                work = Path(d)
                files = c['files'].copy()
                for path,body in files.items():
                    (work/path).parent.mkdir(exist_ok=True,parents=True)
                    (work/path).write_text(body)
                for i in range(len(c['turns'])):
                    for side in ['kb','codex']:
                        self.assertIn(prompt(name, i), command(work,work,name,side,i,'x')[-1])
                    if i and 'updates' in c:
                        for k,body in c['updates'].items():
                            (work/k).write_text(body)
                            files[k] = body
                    evidence = [dict(name='fs_read',path=p,failed=False) for p in files]
                    if 'missing' in c:
                        evidence.insert(0,dict(name='fs_read',path=c['missing'],failed=True))
                    expected = c.get('expected', ['tested'])
                    if name.startswith('memory'):
                        if i < len(c['turns']) - 1:
                            expected = ['STORED']
                        else:
                            evidence = []
                    elif i:
                        expected = c['next_expected']
                    t = dict(ok=True, session='eval-0000000000000000', answer='|'.join(map(str,expected)),
                             tools=evidence, reads=list(files), testedAfterEdit=True)
                    def check(turn=t):
                        return assess(name, work, files, turn, i)['passed']
                    if 'target' in c:
                        p = work / c['target']
                        self.assertFalse(check(), name)
                        if 'reference' in c:
                            self.assertNotEqual(subprocess.run(PUBLIC.split(),cwd=d,capture_output=True).returncode,0)
                            self.assertFalse(all(check_js(c,p.read_bytes())[2:]))
                            p.write_text(c['reference'])
                            ran = subprocess.run(PUBLIC.split(),cwd=d,capture_output=True)
                            self.assertEqual(ran.returncode,0)
                            self.assertIn(MARKER.encode(),ran.stdout)
                            self.assertFalse(check(dict(t,testedAfterEdit=False)))
                        else:
                            body = c['next_final' if i else 'final']
                            p.write_text(body if isinstance(body,str) else json.dumps(body))
                    self.assertTrue(check(), name)
                    self.assertFalse(check(dict(t,ok=False)),name)
                    self.assertFalse(check(dict(t,answer='')),name)
                    if files and not name.startswith('code') and evidence:
                        self.assertFalse(check(dict(t,reads=[])), name)
                    if c.get('missing'):
                        self.assertFalse(check(dict(t,tools=evidence[1:])))
                    if name.startswith('memory') and not evidence:
                        self.assertFalse(check(dict(t,tools=[dict(name='fs_list',path='.',failed=False)])))
                    extra = work/'extra'
                    extra.write_text('unexpected')
                    self.assertFalse(check(),name)
                    extra.unlink()

    def test_verification_order(self):
        def event(kind, **fields):
            return json.dumps(dict(type=kind, **fields)).encode() + b'\n'
        for side in ('kb','codex'):
            if side == 'kb':
                edit = event('tool:end',data=dict(toolName='fs_replace',success=True))
                verify = event('tool:end',data=dict(toolName='verify_node',success=True,output=MARKER))
            else:
                edit = event('item.completed',item=dict(type='file_change',status='completed'))
                verify = event('item.completed',item=dict(type='command_execution',exit_code=0,
                                command="/bin/zsh -lc '" + PUBLIC + "'",aggregated_output=MARKER))
            self.assertTrue(tested_after_edit(side,edit+verify))
            for bad in [verify,edit,edit+verify+edit,edit+verify.replace(MARKER.encode(),b''),
                        edit+verify.replace(b'verify_node' if side == 'kb' else PUBLIC.encode(),b'another command')]:
                self.assertFalse(tested_after_edit(side,bad))


if __name__ == '__main__':
    unittest.main()
