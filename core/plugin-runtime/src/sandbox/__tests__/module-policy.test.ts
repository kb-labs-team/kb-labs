import { describe, expect, it } from 'vitest';
import {
  BLOCKED_BUILTINS,
  evaluateModulePolicy,
  isBuiltinBlocked,
  matchesModuleSpecifier,
  normalizeModuleSpecifier,
} from '../module-policy.js';

describe('module-policy', () => {
  it('strips node: prefix, query, and hash fragments', () => {
    expect(normalizeModuleSpecifier('node:fs/promises?cache=1#frag')).toBe('fs/promises');
    expect(normalizeModuleSpecifier('  node:child_process  ')).toBe('child_process');
    expect(normalizeModuleSpecifier('dns/promises')).toBe('dns/promises');
  });

  it('matches exact specifiers and trailing /* rules without sibling prefix leaks', () => {
    expect(matchesModuleSpecifier('node:fs/promises', 'fs/*')).toBe(true);
    expect(matchesModuleSpecifier('fs', 'fs/*')).toBe(true);
    expect(matchesModuleSpecifier('fs-extra', 'fs/*')).toBe(false);
    expect(matchesModuleSpecifier('node:net', 'net')).toBe(true);
  });

  it('hard-blocks all BLOCKED_BUILTINS in both enforce and compat modes', () => {
    for (const builtin of BLOCKED_BUILTINS) {
      expect(isBuiltinBlocked(`node:${builtin}`)).toBe(true);
      const compatDecision = evaluateModulePolicy(`node:${builtin}`, {}, 'compat');
      const enforceDecision = evaluateModulePolicy(builtin, {}, 'enforce');
      expect(compatDecision.decision).toBe('block');
      expect(compatDecision.shouldThrow).toBe(true);
      expect(enforceDecision.decision).toBe('block');
      expect(enforceDecision.shouldThrow).toBe(true);
    }
  });

  it('warns and allows fs/http/child_process in compat mode but blocks them in enforce mode', () => {
    for (const spec of ['node:fs', 'node:http', 'node:child_process']) {
      const compat = evaluateModulePolicy(spec, {}, 'compat');
      expect(compat.allowed).toBe(true);
      expect(compat.shouldThrow).toBe(false);
      expect(compat.shouldWarn).toBe(true);

      const enforce = evaluateModulePolicy(spec, {}, 'enforce');
      expect(enforce.allowed).toBe(false);
      expect(enforce.shouldThrow).toBe(true);
      expect(enforce.decision).toBe('block');
    }
  });

  it('enforces deny-first when imports.blocked overlaps imports.allowed', () => {
    const permissions = {
      imports: {
        allowed: ['node:fs', 'node:net'],
        blocked: ['node:net'],
      },
    };
    const denied = evaluateModulePolicy('node:net', permissions, 'compat');
    expect(denied.decision).toBe('block');
    expect(denied.category).toBe('explicit-blocked');
    expect(denied.shouldThrow).toBe(true);

    const allowed = evaluateModulePolicy('node:fs', permissions, 'enforce');
    expect(allowed.decision).toBe('allow');
    expect(allowed.category).toBe('explicit-allowed');
    expect(allowed.shouldThrow).toBe(false);
  });
});
