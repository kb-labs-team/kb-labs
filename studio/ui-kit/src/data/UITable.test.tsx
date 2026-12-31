import { expect, it, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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

// case: S-122.7
// case: S-477.5
it('marks interactive onRow clickable rows with pointer affordance and keyboard activation while keeping passive rows neutral', () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media, matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const onOpen = vi.fn();
  const columns = [{ key: 'name', title: 'Name', dataIndex: 'name' }];
  const data = [
    { name: 'Interactive case', clickable: true },
    { name: 'Read-only case', clickable: false },
  ];

  render(
    <UITable
      ariaLabel="Product cases"
      columns={columns}
      dataSource={data}
      rowKey="name"
      pagination={false}
      onRow={(record) => (record.clickable ? { onClick: () => onOpen(record.name) } : {})}
    />,
  );

  const interactiveRow = screen.getByText('Interactive case').closest('tr')!;
  const passiveRow = screen.getByText('Read-only case').closest('tr')!;

  const clickableRowClass = styles.clickableRow ?? '';
  expect(clickableRowClass).not.toBe('');
  expect(interactiveRow.classList.contains(clickableRowClass)).toBe(true);
  expect(interactiveRow.getAttribute('data-clickable')).toBe('true');
  expect(interactiveRow.getAttribute('tabindex')).toBe('0');

  expect(passiveRow.classList.contains(clickableRowClass)).toBe(false);
  expect(passiveRow.getAttribute('data-clickable')).toBeNull();

  fireEvent.keyDown(interactiveRow, { key: 'Enter' });
  expect(onOpen).toHaveBeenCalledWith('Interactive case');
});
