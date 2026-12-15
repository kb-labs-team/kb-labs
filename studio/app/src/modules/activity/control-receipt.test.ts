import { describe, expect, it } from 'vitest'
import { controlReceiptState } from './control-receipt'

describe('control receipt state', () => {
  it('keeps waiting through unrelated progress updates', () => {
    expect(controlReceiptState('command-1', { id: 'command-1', status: 'uncertain' })).toBe('waiting')
    expect(controlReceiptState('command-1', { id: 'command-2', status: 'acknowledged' })).toBe('waiting')
  })
  it('recognizes the result of the matching command', () => {
    expect(controlReceiptState('command-1', { id: 'command-1', status: 'acknowledged' })).toBe('acknowledged')
    expect(controlReceiptState('command-1', { id: 'command-1', status: 'rejected' })).toBe('rejected')
  })
})
