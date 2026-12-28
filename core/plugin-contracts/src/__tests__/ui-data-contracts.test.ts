import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  ListData,
  ListItem,
  MetricData,
  SelectData,
  SelectOptionItem,
  TableData,
  TableRow,
} from '../ui-data-contracts.js';

interface PluginRow extends TableRow {
  id: string;
  enabled: boolean;
}

describe('ui-data-contracts', () => {
  it('supports standalone TableData, SelectData, MetricData, and ListData JSON round-trips', () => {
    const table: TableData<PluginRow> = {
      rows: [{ id: 'commit', enabled: true }],
      total: 1,
    };
    const selectOption: SelectOptionItem = {
      label: 'Enforce',
      value: 'enforce',
      description: 'Block disallowed imports',
      disabled: false,
    };
    const select: SelectData = {
      options: [selectOption],
      value: 'enforce',
    };
    const metric: MetricData = {
      label: 'Violations',
      value: 0,
      trend: 'down',
      delta: -2,
      unit: 'issues',
    };
    const item: ListItem = {
      id: 'item-1',
      title: 'Sandbox active',
      status: 'ok',
      metadata: { mode: 'compat' },
    };
    const list: ListData = {
      items: [item],
      total: 1,
    };

    expect(JSON.parse(JSON.stringify(table))).toEqual(table);
    expect(JSON.parse(JSON.stringify(select))).toEqual(select);
    expect(JSON.parse(JSON.stringify(metric))).toEqual(metric);
    expect(JSON.parse(JSON.stringify(list))).toEqual(list);

    expectTypeOf(table.rows).toEqualTypeOf<PluginRow[]>();
    expectTypeOf(select.options).toEqualTypeOf<SelectOptionItem[]>();
    expectTypeOf(metric.value).toEqualTypeOf<string | number>();
    expectTypeOf(list.items).toEqualTypeOf<ListItem[]>();
  });
});
