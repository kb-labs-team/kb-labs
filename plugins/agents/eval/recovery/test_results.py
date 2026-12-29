"""Regression controls for paired reporting. No models or active run needed."""
import unittest
from results import summarize
from results import compute, counters, index_rows, interval


class Analysis(unittest.TestCase):
    def test_resume_counters_are_per_codex_thread_and_per_native_request(self):
        def turn(n):
            return dict(seconds=1, tools=[], usage=[dict(input_tokens=n, cached_input_tokens=n-2, output_tokens=n//2)])
        def attempt(engine, *counts):
            return dict(engine=engine, passed=True, turns=[turn(n) for n in counts])
        codex = summarize([attempt('codex',10,24), attempt('codex',15)],'total')['usage']
        self.assertEqual((codex['knownInput'],codex['knownCache'],codex['knownOutput']), (39,35,19))
        native = summarize([attempt('kb',10,24),attempt('kb',15)],'total')['usage']
        self.assertEqual((native['knownInput'],native['knownCache'],native['knownOutput']), (49,43,24))
        with self.assertRaises(ValueError):
            summarize([attempt('codex',11,10)],'total')

    def test_partial_pair_does_not_get_an_estimate(self):
        rows = {}
        index_rows(rows, 1, [dict(engine='kb', name='resilience1', passed=True)])
        summary = compute(rows, 'total')
        self.assertEqual((summary['plannedPairs'], summary['pairs']), (36, 0))
        self.assertIsNone(summary['ratio'])
        self.assertIsNone(summary['interval'])
        with self.assertRaises(ValueError):
            index_rows(rows, 1, [dict(engine='kb', name='resilience1', passed=False)])

    def test_execution_is_separate_from_correctness(self):
        rows = {}
        for engine in ('kb', 'codex'):
            index_rows(rows, 1, [dict(engine=engine, name='resilience1', completed=True,
                answerCorrect=False, artifactCorrect=True, passed=False)])
        summary = compute(rows, 'total')
        self.assertEqual(summary['kb']['completedWrong'], 1)
        self.assertEqual(summary['codex']['wrongArtifacts'], 0)
        self.assertEqual(summary['kb']['solved'], 0)

    def test_messages_counters_must_be_declared(self):
        usage = [dict(input_tokens=365, cached_input_tokens=2935, output_tokens=7)]
        with self.assertRaises(ValueError):
            counters(usage, 'total')
        measured = counters(usage, 'fresh')
        self.assertEqual(measured['knownInput'], 3300)
        self.assertEqual(measured['inputLessKnownCache'], 365)
        self.assertIsNone(measured['totalInput'])
        usage.append(dict(input_tokens=10, cached_input_tokens=None, output_tokens=1))
        self.assertEqual(counters(usage, 'fresh')['unknownCache'], 1)
        usage[0]['input_tokens'] = 3300
        self.assertEqual(counters(usage, 'total')['inputLessKnownCache'], 375)

    def test_bootstrap_retains_repeats_and_undefined_ratios(self):
        band = interval([(3, 0), (0, 3)])
        self.assertEqual(band['ratio95'], [0, 1])
        self.assertGreater(band['undefined'], 4000)
        self.assertIsNone(interval([(2, 0)])['ratio95'])


if __name__ == '__main__':
    unittest.main()
