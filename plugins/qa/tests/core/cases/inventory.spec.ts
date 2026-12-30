import { describe, expect, it } from 'vitest';
import type { QACase, QACaseClaim } from '../../../src/contracts/index.js';
import { buildQACaseEvidenceInventory } from '../../../src/core/cases/inventory.js';

function makeCase(id: string, release: boolean): QACase {
  return {
    id, title: id, persona: 'developer', area: 'qa', priority: 'P1', status: 'active', release,
    modes: ['local'], surfaces: ['cli'], file: `docs/qa/scenarios/${id}.md`,
    steps: [{ id: `${id}.1`, action: 'inspect', expected: 'inventory is shown', line: 1 }],
  };
}

describe('buildQACaseEvidenceInventory', () => {
  // case: S-314.1
  it('reports declared claims separately from missing profile and evidence provenance dimensions', () => {
    const cases = [makeCase('S-314', false), makeCase('S-400', true)];
    const claims: QACaseClaim[] = [{
      id: 'S-400.1', stepId: 'S-400.1', kind: 'unit', source: 'src/example.test.ts', line: 12,
    }];

    const inventory = buildQACaseEvidenceInventory(cases, claims);

    expect(inventory.schema).toBe('kb.qa-case-evidence-inventory/v2');
    expect(inventory.policy.release1).toEqual({
      requiredModes: ['local', 'secured'],
      requiredProfiles: ['local-linux', 'local-macos', 'secured-linux'],
      requiredOperatingSystems: ['macos', 'linux'],
      executionModels: ['in-process', 'subprocess', 'worker-pool'],
      executionModelApplicability: 'only-where-relevant',
    });
    expect(inventory.totals).toMatchObject({
      cases: 2, steps: 2, activeReleaseSteps: 1,
      activeReleaseStepsWithoutClaims: 0,
      activeReleaseStepsWithoutJourneyOrE2EClaim: 1,
    });
    expect(inventory.steps[1]).toMatchObject({
      stepId: 'S-400.1', ownership: 'UNIT_ONLY',
      profileDeclarations: {
        operatingSystem: 'UNDECLARED', runtime: 'UNDECLARED', executionModel: 'UNDECLARED',
        requestAndConfigProvenance: 'UNDECLARED', candidateArtifactIdentity: 'UNDECLARED',
      },
    });
    expect(inventory.policy.sourceDeclarations).toMatchObject({
      partiallyDeclaredProfileDimensions: [],
      declaredProfileDimensions: [],
      missingProfileDimensions: expect.arrayContaining(['executionModel']),
    });
  });

  // case: S-314.1
  it('does not treat a claim as a passing run result', () => {
    const inventory = buildQACaseEvidenceInventory([makeCase('S-400', true)], [{
      id: 'S-400.1', stepId: 'S-400.1', kind: 'journey', source: 'journey.py', line: 9,
    }]);
    expect(inventory.steps[0]).toMatchObject({ ownership: 'CLAIMED' });
    expect(inventory.steps[0]).not.toHaveProperty('runStatus');
  });

  // case: S-314.1
  it('reports declared backend applicability as an unevaluated expectation and does not infer OS', () => {
    const testCase = makeCase('S-314', false);
    testCase.steps[0]!.executionModels = ['in-process', 'subprocess', 'worker-pool'];
    const inventory = buildQACaseEvidenceInventory([testCase], []);

    expect(inventory.steps[0]).toMatchObject({
      profileDeclarations: { operatingSystem: 'UNDECLARED', executionModel: 'DECLARED' },
      profileExpectations: {
        executionModel: {
          required: ['in-process', 'subprocess', 'worker-pool'],
          evaluation: 'NOT EVALUATED',
        },
      },
    });
    expect(inventory.steps[0]).not.toHaveProperty('profileExpectations.executionModel.result', 'PASS');
  });

  // case: S-314.1
  it('classifies execution-model declarations as missing, partial, or complete from the step data', () => {
    const declared = makeCase('S-314', false);
    declared.steps[0]!.executionModels = ['subprocess'];
    const undeclared = makeCase('S-315', false);

    const noneDeclared = buildQACaseEvidenceInventory([undeclared], []).policy.sourceDeclarations;
    const partiallyDeclared = buildQACaseEvidenceInventory([declared, undeclared], []).policy.sourceDeclarations;
    const allDeclared = buildQACaseEvidenceInventory([declared], []).policy.sourceDeclarations;

    expect(noneDeclared).toMatchObject({
      declaredProfileDimensions: [],
      partiallyDeclaredProfileDimensions: [],
    });
    expect(noneDeclared.missingProfileDimensions).toContain('executionModel');

    expect(partiallyDeclared).toMatchObject({
      declaredProfileDimensions: [],
      partiallyDeclaredProfileDimensions: ['executionModel'],
    });
    expect(partiallyDeclared.missingProfileDimensions).not.toContain('executionModel');

    expect(allDeclared).toMatchObject({
      declaredProfileDimensions: ['executionModel'],
      partiallyDeclaredProfileDimensions: [],
    });
    expect(allDeclared.missingProfileDimensions).not.toContain('executionModel');
  });
});
