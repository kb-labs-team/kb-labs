"""Offline controls. No model or project state required."""
import itertools
import json
from pathlib import Path
import tempfile
import unittest

from footprint import footprint, profile
from score import ARMS, e, measure, read, schedule


def attempt(engine, passed, *usage):
    turns = [dict(usage=[dict(input_tokens=i, cached_input_tokens=c, output_tokens=o)],
                  seconds=1, exit=0, tools=[], reports=0, models=[],
                  checkpoint=dict(scope=True, artifactCorrect=None, evidence=True,
                                  answerCorrect=passed, checks=None)) for i,c,o in usage]
    return dict(engine=engine, turns=turns, passed=passed, completed=True)


class Screen(unittest.TestCase):
    def test_orders_and_cases(self):
        plan = list(schedule(e.FAMILIES))
        self.assertEqual(len(plan), 8)
        self.assertEqual(len({n for n,_ in plan}), len(plan))
        self.assertEqual(set(itertools.permutations(ARMS)), {o for _,o in plan})
        for name, order in plan:
            self.assertIn(name, e.CASES)
            self.assertCountEqual(ARMS, order)

    def test_attempts_cost_even_when_the_answer_is_wrong(self):
        results = measure([attempt('kb', True, (10, None, 2), (20, 17, 3)),
                           attempt('kb', False, (15, 11, 6))])
        self.assertEqual(results['completedWrong'], 1)
        self.assertEqual(results['perSolved'], dict(input=45, output=11, seconds=3,
                                                     tools=0, freshMin=7, freshMax=17))

    def test_resume_counts_codex_once_and_rejects_resets(self):
        rows = [attempt('codex', False, (10, 4, 2), (22, 14, 5))]
        self.assertIsNone(measure(rows)['perSolved'])
        self.assertEqual(measure(rows)['total']['input'], 22)
        with self.assertRaises(ValueError):
            measure([attempt('codex', True, (10, 4, 2), (9, 5, 3))])

    def test_no_counter_is_not_free(self):
        row = attempt('kb', True, (10, 4, 2))
        row['turns'][0]['usage'] = []
        self.assertTrue(measure([row])['missingUsage'])
        self.assertNotIn('input', measure([row])['perSolved'])

    def test_partial_run_has_no_score(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / 'manifest.json').write_text('{}')
            with self.assertRaises(FileNotFoundError):
                read(Path(root))

    def test_unused_is_session_scoped_and_later_calls_count(self):
        with tempfile.TemporaryDirectory() as root:
            paths = []
            for n in range(2):
                session = Path(root) / str(n)
                session.mkdir()
                path = session / 'context-snapshots.json'
                definition = dict(kind='base_tool_definition', name='read', tokens=8)
                path.write_text(json.dumps([dict(sources=[definition], totalTokens=8)] * 2))
                event = dict(type='tool:start', data=dict(toolName='read' if n else 'other'))
                (session / 'events.ndjson').write_text(json.dumps(event))
                paths.append(path)
            self.assertEqual(profile(paths)['localWithoutInvocation'], 16)

    def test_source_names_stay_local(self):
        sources = [dict(kind='system', name='Core instructions', tokens=20),
                   dict(kind='file', name='private', tokens=42)]
        self.assertEqual(footprint([dict(sources=sources, totalTokens=62)]),
                         dict(requests=1, estimated=62, sources=dict(core=20, file=42)))
        with self.assertRaises(ValueError):
            footprint([dict(sources=sources, totalTokens=63)])


if __name__ == '__main__':
    unittest.main()
