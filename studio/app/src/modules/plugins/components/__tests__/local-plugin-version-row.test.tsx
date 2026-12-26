// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { formatShortIntegrity, PackageRow } from '../marketplace-package-row';

describe('PackageRow unified local/marketplace version & digest (S-406.5)', () => {
  // case: S-406.5
  it('renders unified version and source metadata on list rows without inline hash noise, and formats short digests for detail view', () => {
    const { getAllByText, queryByTitle } = render(
      <MemoryRouter>
        <PackageRow
          kind="plugin"
          name="FinOps"
          identity="@kb-labs/finops"
          version="2.121.0"
          integrity="sha256-abcdef1234567890"
          scope="Platform"
          source="local"
          detailPath="/marketplace/installed/plugin/%40kb-labs%2Ffinops"
        />
        <PackageRow
          kind="plugin"
          name="Commit"
          identity="@kb-labs/commit"
          version="2.121.0"
          integrity="sha512-1234567890abcdef"
          scope="Platform"
          source="marketplace"
          detailPath="/marketplace/installed/plugin/%40kb-labs%2Fcommit"
        />
      </MemoryRouter>,
    );

    expect(getAllByText('v2.121.0')).toHaveLength(2);
    expect(getAllByText('Local')).toHaveLength(1);
    expect(getAllByText('Marketplace')).toHaveLength(1);
    expect(queryByTitle('sha256-abcdef1234567890')).toBeNull();
    expect(queryByTitle('sha512-1234567890abcdef')).toBeNull();
    expect(formatShortIntegrity('sha256-abcdef1234567890')).toBe('sha256:abcdef12');
    expect(formatShortIntegrity('sha512-1234567890abcdef')).toBe('sha512:12345678');
  });
});
