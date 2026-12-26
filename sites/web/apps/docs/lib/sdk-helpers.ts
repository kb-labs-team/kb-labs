export function sdkImportPath(pkgName: string, subpath: string): string {
  return subpath === '.' ? pkgName : `${pkgName}${subpath.slice(1)}`;
}

export function sdkEntrypointId(pkgName: string, subpath: string): string {
  const full = sdkImportPath(pkgName, subpath);
  return full.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
}
