/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';

describe('PluginAIAssistantModal', () => {
  afterEach(cleanup);

  // case: S-182.14
  it('fills an editable draft from a topic and submits it once by keyboard', async () => {
    const onAsk = vi.fn().mockResolvedValue({
      answer: '**First answer**',
      usage: { promptTokens: 2, completionTokens: 3 },
    });
    render(<PluginAIAssistantModal open onClose={vi.fn()} pluginId="example" pluginName="Example" onAsk={onAsk} />);
    const input = screen.getByRole('textbox');
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(screen.getByRole('button', { name: 'Ask' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Permissions' }));
    expect(onAsk).not.toHaveBeenCalled();
    expect((input as HTMLTextAreaElement).value).toContain('permissions');
    fireEvent.change(input, { target: { value: 'Explain permissions' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    await screen.findByText('First answer');
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk).toHaveBeenCalledWith('Explain permissions');
  });

  // case: S-182.14
  it('keeps earlier answers during loading and preserves a failed draft for retry', async () => {
    let rejectRequest!: (error: Error) => void;
    const onAsk = vi.fn()
      .mockResolvedValueOnce({ answer: 'First answer', usage: { promptTokens: 1, completionTokens: 2 } })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject; }))
      .mockResolvedValueOnce({ answer: 'Second answer', usage: { promptTokens: 1, completionTokens: 2 } });
    render(<PluginAIAssistantModal open onClose={vi.fn()} pluginId="example" pluginName="Example" onAsk={onAsk} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'First question' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByText('First answer');
    fireEvent.change(input, { target: { value: 'Second question' } });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(onAsk).toHaveBeenCalledTimes(2);
    expect(screen.getByText('First answer')).toBeDefined();
    rejectRequest(new Error('Unavailable'));
    await screen.findByText('Unavailable');
    expect((input as HTMLTextAreaElement).value).toBe('Second question');
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByText('Second answer');
  });
});
