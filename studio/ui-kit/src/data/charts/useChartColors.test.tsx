import { describe, expect, it } from 'vitest';
import { ConfigProvider } from 'antd';
import { renderHook } from '@testing-library/react';
import { useChartColors } from './useChartColors';

describe('useChartColors', () => {
  it('uses the active theme series colors for the first chart series', () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ConfigProvider theme={{ token: { blue: '#13579b', green: '#2468ac', gold: '#3579bd', red: '#468ace', colorPrimary: 'var(--link)' } }}>
        {children}
      </ConfigProvider>
    );
    const { result } = renderHook(() => useChartColors(), { wrapper });

    expect(result.current.colors.slice(0, 4)).toEqual([
      '#13579b', '#2468ac', '#3579bd', '#468ace',
    ]);
    expect(new Set(result.current.colors).size).toBe(10);
    expect(new Set(result.current.extendedColors).size).toBe(20);
    for (const color of result.current.extendedColors) {
      expect(color).toMatch(/^#[a-f0-9]{6}$/i);
    }
    expect(result.current.mapColors([{ series: 'a' }, { series: 'b' }], 'series')).toEqual({
      a: '#13579b', b: '#2468ac',
    });
  });
});
