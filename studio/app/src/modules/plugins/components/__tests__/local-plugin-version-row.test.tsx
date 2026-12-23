// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PackageRow } from '../marketplace-package-row';

describe('PackageRow unified local/marketplace version & digest (S-406.5)', () => {
  // case: S-406.5
  it('renders version, source label, and short integrity digest identically for local and marketplace plugins', () => {
    const { getAllByText, getByTitle } = render(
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
    expect(getByTitle('sha256-abcdef1234567890').textContent).toBe('sha256:abcdef12');
    expect(getByTitle('sha512-1234567890abcdef').textContent).toBe('sha512:12345678');
  });
});
