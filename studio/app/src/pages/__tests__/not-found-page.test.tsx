/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { NotFoundPage } from '../not-found-page.js';

describe('NotFoundPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders 404 badge, exact heading, requested path with query, and quick navigation links', () => {
    render(
      <MemoryRouter initialEntries={['/activate?foo=1']}>
        <NotFoundPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.getByText('404')).toBeTruthy();
    expect(screen.getByText('Route not found')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(screen.getByText('/activate?foo=1')).toBeTruthy();

    expect(screen.getByRole('button', { name: 'Go to Dashboard' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Dashboard' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/projects');
    expect(screen.getByRole('link', { name: 'Marketplace' }).getAttribute('href')).toBe('/marketplace');
    expect(screen.getByRole('link', { name: 'Metrics' }).getAttribute('href')).toBe('/observability/prometheus-metrics');
    expect(screen.getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/observability/logs');
    expect(screen.queryByRole('button', { name: 'Install a plugin' })).toBeNull();
  });

  it('renders plugin-specific context and Install a plugin action pointing to /marketplace for /p/* routes', () => {
    render(
      <MemoryRouter initialEntries={['/p/unknown-plugin/overview']}>
        <NotFoundPage />
      </MemoryRouter>,
    );

    expect(screen.getByText('Plugin route unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Install a plugin' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Go to Dashboard' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Dashboard' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/projects');
    expect(screen.queryByRole('link', { name: 'Marketplace' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Metrics' }).getAttribute('href')).toBe('/observability/prometheus-metrics');
    expect(screen.getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/observability/logs');
    expect(screen.getByText('/p/unknown-plugin/overview')).toBeTruthy();
  });

  it('copies the requested path when clicking Copy path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <MemoryRouter initialEntries={['/missing/route?tab=2']}>
        <NotFoundPage />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('/missing/route?tab=2');
    });
    expect(screen.getByRole('button', { name: 'Path copied' })).toBeTruthy();
  });
});
