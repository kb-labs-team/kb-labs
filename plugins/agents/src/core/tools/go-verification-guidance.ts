import * as path from 'node:path';
import type { VerificationGuidance } from '../middleware/builtin/factsheet-middleware.js';

export function createGoVerificationGuidance(): VerificationGuidance {
  const state = {
    editedGoTest: false, suggestedRegression: false, verificationReminder: false,
    repairCheck: undefined as 'failed' | 'edited' | undefined,
    consecutiveChecks: 0, checkJustRan: false,
  };
  return {
    progressReset() {
      Object.assign(state, {
        editedGoTest: false, suggestedRegression: false, verificationReminder: false,
        repairCheck: undefined, consecutiveChecks: 0, checkJustRan: false,
      });
    },
    beforeProgress(ctx, { inspections, files, phase }) {
      if (phase === 'early') {
        if (state.checkJustRan) {
          state.checkJustRan = false;
          if (ctx.run.meta.get<string>('verification', 'status') !== 'passed') {
            state.consecutiveChecks = 0;
          } else if (state.consecutiveChecks >= 2 && ctx.run.meta.get<boolean>('verification', 'otherEdit') &&
                     ctx.run.tools.some(tool => tool.name === 'verify_go')) {
            return { text: 'The selected check already passed twice without an intervening edit. If requirements are covered, report now with the tested scope. Otherwise target the specific gap. Avoid repeating inspections or checks unless requested or needed for new evidence.', resetInspections: true };
          }
        }
        if (state.repairCheck === 'edited') {
          state.repairCheck = undefined;
          if (ctx.run.meta.get<string>('verification', 'status') === 'pending' &&
              !ctx.run.meta.get<boolean>('mode', 'isPlanMode') &&
              ctx.run.tools.some(tool => tool.name === 'verify_go')) {
            state.verificationReminder = false;
            return 'A change followed a failed check. If the repair is ready, call verify_go alone with {} now. A pending check is a next action. Finish linked edits first if necessary. Respect permission limits.';
          }
        }
        return undefined;
      }
      if (!state.suggestedRegression && !state.editedGoTest && inspections >= 4 &&
          ctx.run.meta.get<boolean>('verification', 'changedOnly') &&
          !ctx.run.meta.get<boolean>('mode', 'isPlanMode') &&
          ctx.run.tools.some(tool => tool.name === 'fs_write') &&
          ctx.run.tools.some(tool => tool.name === 'verify_go')) {
        const production = new Set(files.filter(file => file.endsWith('.go') && !file.endsWith('_test.go'))
          .map(file => path.dirname(file)));
        if (files.some(file => file.endsWith('_test.go') && production.has(path.dirname(file)))) {
          state.suggestedRegression = true;
          return 'Implementation and test examples in the same directory are available. If regression work is requested and permitted, use fs_write for a new sibling *_test.go file now. Reproduce one user-visible symptom with the existing fixture pattern and assert the exact outcome. Keep existing tests intact. Run verify_go alone with {} when permitted. If a necessary detail is missing, look up only that detail.';
        }
      }
      if (state.verificationReminder && inspections >= 3 &&
          ctx.run.tools.some(tool => tool.name === 'verify_go') &&
          ctx.run.meta.get<string>('verification', 'status') === 'pending') {
        state.verificationReminder = false;
        return state.editedGoTest
          ? '[Verification] Test edits are ready to check. Call verify_go with {} alone and use the actual diagnostics to guide further work.'
          : '[Verification] If regression tests were requested, add them now using the evidence gathered. Run verify_go with {} as soon as the changes are ready.';
      }
      return undefined;
    },
    progressAfter(ctx, result) {
      if (ctx.toolName === 'verify_go') {
        const failed = result.metadata?.failedNames;
        state.repairCheck = !result.success && ctx.run.meta.get<boolean>('verification', 'changedOnly') &&
          (result.metadata?.buildFailure || (Array.isArray(failed) && failed.length > 0)) ? 'failed' : undefined;
        state.consecutiveChecks = result.success ? state.consecutiveChecks + 1 : 0;
        state.checkJustRan = true;
      } else if (['fs_write', 'fs_patch', 'fs_replace', 'fs_edit', 'mass_replace',
                  'shell_exec', 'task_submit', 'task_collect'].includes(ctx.toolName)) {
        state.consecutiveChecks = 0;
        state.checkJustRan = false;
      }
      if (result.success && result.output && ['fs_write', 'fs_replace', 'fs_patch', 'fs_edit'].includes(ctx.toolName)) {
        const file = result.metadata?.filePath ?? ctx.input.path;
        state.verificationReminder = true;
        if (state.repairCheck === 'failed') { state.repairCheck = 'edited'; }
        if (typeof file === 'string' && file.endsWith('_test.go')) { state.editedGoTest = true; }
      }
    },
    afterTool(ctx, result) {
    if (ctx.toolName === 'verify_go') {
      const {selectedTests, addedTests, modifiedTests, passedTests, passedNames, failedNames, regressedTests, buildFailure, originalPasses, originalFailures, comparisonIncomplete, packagesWithoutChanges} = result.metadata ?? {};
      const omitted = Array.isArray(packagesWithoutChanges)
        ? packagesWithoutChanges.filter((pkg: unknown) => typeof pkg === 'string' && pkg.length <= 180 &&
          /^\.(?:\/[\w][\w.-]*)*$/.test(pkg)).slice(0, 12) : [];
      ctx.run.meta.set('verification', 'packagesWithoutChanges', omitted.join(', '));
      const observed = (names: unknown) => result.success && Array.isArray(names) && typeof passedTests === 'number' && passedTests > 0
        ? names.filter((name: unknown) => typeof name === 'string' && name.length <= 300 &&
          /^\.(?:\/[\w][\w.-]*)*\/Test\w{1,120}$/.test(name)).slice(0, Math.min(3, passedTests)) : [];
      ctx.run.meta.set('verification', 'originalPasses', observed(originalPasses).join(', '));
      ctx.run.meta.set('verification', 'originalFailures', observed(originalFailures).join(', '));
      ctx.run.meta.set('verification', 'comparisonIncomplete', result.success && comparisonIncomplete === true);
      let diagnostic = '';
      if (!result.success && buildFailure && typeof buildFailure === 'object' &&
          'package' in buildFailure && typeof buildFailure.package === 'string' &&
          /^[\w./-]{1,180}$/.test(buildFailure.package) &&
          'locations' in buildFailure && Array.isArray(buildFailure.locations)) {
        const locations = buildFailure.locations.filter((loc: unknown) =>
          typeof loc === 'string' && /^[\w./-]{1,180}\.go:\d+:\d+$/.test(loc)).slice(0, 3);
        diagnostic = `Build failed in ${buildFailure.package} at ${locations.join(', ')}. Repair compilation before evaluating behavior.`;
      }
      if (!result.success && !diagnostic && Array.isArray(failedNames)) {
        const failed = failedNames.filter((name: unknown) =>
          typeof name === 'string' && /^Test\w{1,120}$/.test(name)).slice(0, 3);
        if (failed.length) {diagnostic = 'Failed focused tests: ' + failed.join(', ') + '. Inspect the failing assertions before retrying.';}
      }
      if (!result.success && !buildFailure && Array.isArray(regressedTests)) {
        const regressions = regressedTests.filter((name: unknown) => typeof name === 'string' &&
          name.length <= 300 && /^\.(?:\/[\w][\w.-]*)*\/Test\w{1,120}$/.test(name)).slice(0, 3);
        if (regressions.length) {
          diagnostic += ' Previously passed, now failing: ' + regressions.join(', ') +
            '. Review the latest edits and preserve the passing behavior.';
        }
      }
      ctx.run.meta.set('verification', 'checkDiagnostic', diagnostic);
      if (ctx.run.meta.get<boolean>('verification', 'changedOnly') &&
          ctx.run.meta.get<boolean>('verification', 'testEdited') &&
          !ctx.run.meta.get<boolean>('verification', 'otherEdit')) {
        const names = Array.isArray(passedNames) && typeof passedTests === 'number' && passedTests > 0
          ? passedNames.filter((name: unknown) => typeof name === 'string' && /^Test\w{1,120}$/.test(name))
            .slice(0, Math.min(3, passedTests)) : [];
        ctx.run.meta.set('verification', 'earlyPasses', names.join(', '));
      }
      const counts = typeof selectedTests === 'number' && typeof passedTests === 'number' &&
        selectedTests > 0 && passedTests >= 0 && passedTests <= selectedTests
        ? `${passedTests}/${selectedTests} focused tests passed` : '';
      const scope = counts && typeof addedTests === 'number' && typeof modifiedTests === 'number' &&
        Number.isSafeInteger(addedTests) && Number.isSafeInteger(modifiedTests) &&
        addedTests >= 0 && modifiedTests >= 0 && addedTests + modifiedTests === selectedTests
        ? ` (selection: ${addedTests} new, ${modifiedTests} modified existing)` : '';
      ctx.run.meta.set('verification', 'counts', counts + scope);
      const plan = ctx.run.meta.get<string>('loop', 'runChecklist');
      ctx.run.meta.set('loop', 'checklistNeedsReview', Boolean(result.success && counts &&
        ctx.run.meta.get<boolean>('verification', 'changedOnly') &&
        ctx.run.meta.get<boolean>('verification', 'otherEdit') && plan && /^- \[(pending|in_progress)\] /m.test(plan)));
    }
    if (!result.success) {return;}
    const editPath = result.metadata?.filePath ?? ctx.input.path;
    if (['fs_write', 'fs_replace', 'fs_patch', 'fs_edit'].includes(ctx.toolName) &&
        typeof editPath === 'string') {
      ctx.run.meta.set('verification', 'counts', '');
      ctx.run.meta.set('verification', 'originalPasses', '');
      ctx.run.meta.set('verification', 'originalFailures', '');
      ctx.run.meta.set('verification', 'comparisonIncomplete', false);
      ctx.run.meta.set('verification', 'packagesWithoutChanges', '');
      ctx.run.meta.set('verification', editPath.endsWith('_test.go') ? 'testEdited' : 'otherEdit', true);
    }
    },
    lines(run, changed, remaining) {
      const lines: string[] = [];
  if (run.tools.some(tool => tool.name === 'verify_go')) {
    if (remaining !== undefined && run.meta.get<string>('verification', 'status') !== 'passed') {
      const reserve = 'Reserve time for compilation and repairs.';
      if (changed(reserve)) { lines.push(reserve); }
    }
    const status = run.meta.get<string>('verification', 'status') ?? 'pending';
    const focused = run.meta.get<boolean>('verification', 'changedOnly');
    const testEdited = run.meta.get<boolean>('verification', 'testEdited');
    const otherEdit = run.meta.get<boolean>('verification', 'otherEdit');
    let advice = status === 'passed' ? 'Report once requirements are covered. Edits require a new check.'
      : status === 'failed' ? 'Fix the reported error, then retry alone with {}.'
      : 'After implementation and tests, call alone with {} before further broad inspection.';
    if (focused && !otherEdit && testEdited && status === 'passed') {
      advice = 'Tests already pass without a recorded production edit. Check whether each regression actually detects the reported defect before claiming a fix.';
    } else if (focused && status === 'pending') {
      if (!testEdited) {
        advice = 'No test edit recorded. If requested, reproduce each defect through observable behavior in a named test now. Avoid broad scans.';
      } else if (!otherEdit) {
        advice = 'Test file edited. If permitted, run {} alone before changing production. A build error alone does not demonstrate a behavioral failure.';
      } else {
        advice = 'Test file edited. Run the check alone with {} on the first coherent change. Use diagnostics to guide remaining work.';
      }
    }
    const diagnostic = run.meta.get<string>('verification', 'checkDiagnostic');
    if (status === 'failed' && diagnostic) {advice = diagnostic;}
    const early = run.meta.get<string>('verification', 'earlyPasses');
    const omitted = run.meta.get<string>('verification', 'packagesWithoutChanges');
    if (focused && status !== 'pending' && omitted && changed('omitted:' + omitted)) {
      lines.push('No focused test selected in: ' + omitted + '. Check any remaining cross-package requirements.');
    }
    if (focused && status === 'passed') {
      const failures = run.meta.get<string>('verification', 'originalFailures');
      if (failures && changed('originalFailures:' + failures)) {
        lines.push('Failed on original package sources: ' + failures + '. Verify the failure reason before attributing it to a defect.');
      }
      if (run.meta.get<boolean>('verification', 'comparisonIncomplete') && changed('comparisonIncomplete')) {
        lines.push('Original package comparison incomplete. Missing results do not demonstrate a regression.');
      }
    }
    const controls = run.meta.get<string>('verification', 'originalPasses');
    if (controls && focused && status === 'passed') {
      advice = 'Already passed against original package sources: ' + controls +
        '. For each intended regression, identify the missing trigger or assertion and test it. Keep valid controls. Report any unproven symptom explicitly.';
    } else if (early && focused && otherEdit && status === 'passed') {
      advice = 'Review the trigger conditions of each symptom against a nearby control. Does the test actually enter the faulty branch? Check the combined case and exact result. Fix concrete gaps, otherwise report now. No unchanged rerun is needed.';
    }
    if (early && changed(early)) {
      lines.push(`Passed before production edits: ${early}. Controls can pass. For each intended regression check for missing assertions, including contradictory outcomes, before reporting a fix.`);
    }
    const counts = status !== 'pending' && run.meta.get<string>('verification', 'counts');
    lines.push(`verify_go ${status}. ${counts ? counts + '. ' : ''}${changed(advice) ? advice : ''}`);
  }
      return lines;
    },
  };
}
