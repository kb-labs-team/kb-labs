/** A failed workspace patch invalidates the workspace for subsequent steps. */
export function continuesAfterFailure(uses: string | undefined, requested: boolean | undefined): boolean {
  return requested === true && uses !== 'builtin:workspace-patch';
}
