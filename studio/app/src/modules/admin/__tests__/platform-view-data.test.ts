import { describe, expect, it } from 'vitest';
import { filterApiRoutes, getConfigurationRows, groupApiRoutes } from '../platform-view-data';

describe('platform views', () => {
  it('filters routes by exact method and case-insensitive path in both views', () => {
    const routes = [
      { method: 'GET, POST', url: '/api/projects' },
      { method: 'GET', url: '/api/users' },
      { method: 'PUT', url: '/api/projects/:id' },
    ];
    const result = filterApiRoutes(routes, 'PROJECTS', 'GET');
    expect(result).toEqual([routes[0]]);
    expect(groupApiRoutes(result)).toEqual([
      { segment: 'api', path: '/api', routes: [], children: [
        { segment: 'projects', path: '/api/projects', routes: [routes[0]], children: [] },
      ] },
    ]);
    expect(filterApiRoutes(routes, 'missing', '')).toEqual([]);
  });

  it('includes the root route in the tree', () => {
    const route = { method: 'GET', url: '/' };
    expect(groupApiRoutes([route])).toEqual([
      { segment: '/', path: '/', routes: [route], children: [] },
    ]);
  });

  it('shows explicitly withheld paths omitted from options', () => {
    expect(getConfigurationRows({ logger: { level: 'info' } }, ['logger.token'])).toEqual([
      { path: 'logger.level', value: 'info' },
      { path: 'logger.token', value: 'Withheld' },
    ]);
  });

  it('withholds sensitive and explicitly redacted values at any depth', () => {
    const rows = getConfigurationRows({
      queue: { capacity: 5, password: 'secret', nested: [{ token: 'secret' }] },
      logger: { endpoint: 'hidden', level: 'info' },
    }, ['logger.endpoint']);
    expect(rows).toEqual([
      { path: 'queue.capacity', value: '5' },
      { path: 'queue.password', value: 'Withheld' },
      { path: 'queue.nested.0.token', value: 'Withheld' },
      { path: 'logger.endpoint', value: 'Withheld' },
      { path: 'logger.level', value: 'info' },
    ]);
  });
});
