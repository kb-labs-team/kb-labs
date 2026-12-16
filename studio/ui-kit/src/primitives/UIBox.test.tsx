import { describe, expect, it } from 'vitest';
import { uiKitCatalog } from '../catalog.generated';

describe('UIBox generated catalog metadata', () => {
  // case: S-352.10
  it('keeps design token keys as enum options', () => {
    const box = uiKitCatalog.find((component) => component.name === 'UIBox');
    const padding = box?.props.find((prop) => prop.name === 'p');

    expect(padding).toMatchObject({
      kind: 'enum',
      options: ['0', '1', '2', '3', '4', '5', '6', '8', '10', '12', '16'],
    });
  });
});
