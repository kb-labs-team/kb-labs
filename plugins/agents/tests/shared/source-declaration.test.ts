import { describe, expect, it } from 'vitest';
import { sourceDeclaration } from '../../src/shared/source-declaration.js';

describe('sourceDeclaration', () => {
  it('captures exported and non-exported declarations across supported languages', () => {
    expect(sourceDeclaration.exec('export function runTask() {}')?.[1]).toBe('runTask');
    expect(sourceDeclaration.exec('function helper_1() {}')?.[1]).toBe('helper_1');
    expect(sourceDeclaration.exec('export class MyService {}')?.[1]).toBe('MyService');
    expect(sourceDeclaration.exec('export interface Options {}')?.[1]).toBe('Options');
    expect(sourceDeclaration.exec('type Result = string')?.[1]).toBe('Result');
    expect(sourceDeclaration.exec('func (s *Server) Handle() {}')?.[1]).toBe('Handle');
    expect(sourceDeclaration.exec('func standalone() {}')?.[1]).toBe('standalone');
    expect(sourceDeclaration.exec('def compute_value(x):')?.[1]).toBe('compute_value');
  });

  it('rejects non-declaration lines and indented lines', () => {
    expect(sourceDeclaration.exec('const x = 1;')).toBeNull();
    expect(sourceDeclaration.exec('  function nested() {}')).toBeNull();
    expect(sourceDeclaration.exec('// function commented() {}')).toBeNull();
  });
});
