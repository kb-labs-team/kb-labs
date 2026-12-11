/** Build a Registry endpoint URL from either its service root or Gateway alias. */
export function registryEndpointUrl(registryUrl: string, endpoint: string): string {
  const url = new URL(registryUrl);
  const basePath = url.pathname.replace(/\/$/, '');
  const prefix = basePath.endsWith('/api/v1/registry') ? '' : '/api/v1';
  url.pathname = `${basePath}${prefix}/${endpoint.replace(/^\//, '')}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}
