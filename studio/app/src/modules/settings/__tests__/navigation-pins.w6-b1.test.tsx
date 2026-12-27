/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { NavigationSettings } from '../components/navigation-settings';
import { NavigationItemsProvider, type NavigationItemDescriptor } from '@/providers/navigation-items-provider';
import { SettingsProvider } from '@/providers/settings-provider';

const apps: NavigationItemDescriptor[] = [
  { key: 'plugin-alpha', label: 'Alpha', section: 'delivery' },
  { key: 'plugin-beta', label: 'Beta', section: 'delivery' },
];

describe('contributed navigation pins', () => {
  // case: S-362.10
  it('pins an available App, assigns another to a personal section, and persists both choices', () => {
    render(<MemoryRouter><SettingsProvider><NavigationItemsProvider items={apps}><NavigationSettings /></NavigationItemsProvider></SettingsProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pin Alpha to sidebar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add section' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Section name' }), { target: { value: 'Tools' } });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Section for Beta' }));
    fireEvent.click(screen.getByText('Tools', { selector: '.ant-select-item-option-content' }));
    const saved = JSON.parse(localStorage.getItem('kb-studio-settings') ?? '{}');
    expect(saved.navigation.pinnedKeys).toContain('plugin-alpha');
    const tools = saved.navigation.customSections.find((section: { label: string }) => section.label === 'Tools');
    expect(tools).toBeTruthy();
    expect(saved.navigation.placement['plugin-beta']).toBe(tools.id);
  });
});
