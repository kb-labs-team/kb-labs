import { expect, it, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UITable } from './UITable';
import styles from './UITable.module.css';

afterEach(() => vi.unstubAllGlobals());

// case: S-121.9
it('names the table itself for assistive technology', () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  render(<UITable ariaLabel="Spend by model" rowKey="model" pagination={false}
    columns={[{ key: 'model', title: 'Model', dataIndex: 'model' }]} dataSource={[{ model: 'Example' }]} />);
  expect(screen.getByRole('table', { name: 'Spend by model' })).toHaveTextContent('Example');
});

// case: S-122.7
it('uses the shared table treatment while preserving bordered tables', () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const columns = [{ key: 'name', title: 'Name', dataIndex: 'name' }];
  const { rerender } = render(<UITable columns={columns} dataSource={[{ name: 'Run' }]} rowKey="name" pagination={false} />);
  expect(screen.getByRole('table').closest('.' + styles.unbordered)).toBeTruthy();
  rerender(<UITable columns={columns} dataSource={[{ name: 'Run' }]} rowKey="name" pagination={false} bordered />);
  expect(screen.getByRole('table').closest('.' + styles.unbordered)).toBeNull();
});
