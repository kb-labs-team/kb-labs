"""Small deterministic controls for paired reporting."""
import unittest
from paired import CASES, ENGINES, ROUNDS, compute, interval


def row(name, engine, passed=True):
    checkpoint = dict(checks=None, scope=True,evidence=True,artifactCorrect=True,answerCorrect=passed,passed=passed)
    turn = dict(checkpoint=checkpoint,ok=True,seconds=1,models=[],tools=[],usage=[])
    return dict(name=name,engine=engine,completed=True,passed=passed,turns=[turn]*len(CASES[name]['turns']))


class PairedTests(unittest.TestCase):
    def test_partial(self):
        rows = {('platform1',1,e): row('platform1',e,e=='codex') for e in ENGINES}
        rows['memory1',1,'kb'] = row('memory1','kb')
        report = compute(rows,False)
        self.assertEqual(len(report['failures']),1)
        self.assertEqual(report['overall']['kb']['correctEditWrongAnswer'],1)
        self.assertEqual(report['overall']['kb']['solved'],0)
        self.assertEqual(report['overall']['codex']['solved'],1)
        self.assertIsNone(report['overall']['ratio'])
        self.assertIsNone(report['platform']['interval'])
        with self.assertRaises(ValueError):
            compute(rows,True)

    def test_complete(self):
        rows = {(n,r,e):row(n,e,n!='memory1' or e=='codex') for n in CASES for r in ROUNDS for e in ENGINES}
        report = compute(rows,True)
        self.assertEqual(report['overall']['pairs'],72)
        self.assertEqual(report['overall']['ratio'],69/72)
        self.assertEqual(report['memory']['ratio'],15/18)
        self.assertEqual(report['memory']['byTaskKbCodex']['memory1'],(0,3))
        self.assertEqual(report['code']['interval']['ratio95'],[1,1])
        self.assertLess(report['memory']['interval']['ratio95'][0],.8)
        self.assertEqual(interval([[(3,0)]]),dict(ratio95=[None,None],undefined=20000))
        self.assertEqual(interval([[(0,3)],[(3,3)]])['ratio95'],[.5,.5])


if __name__ == '__main__':
    unittest.main()
