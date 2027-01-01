/** Only simple, short-circuiting chains have unambiguous exit status.
 * No cd, pipes, fallback, substitutions or commands after the build. */
export function buildCommands(command: string): string[] | undefined {
  const commands = command.split('&&').map(part => part.trim());
  const last = commands.pop()?.replace(/ +>{1,2} *[\w.-]+\.log(?: +2>&1)?$/, '');
  // The preflight must be a single child process, not a shell expression.
  // Literal quoting rules rule out substitutions, escaped delimiters and cd.
  const nodeCheck = /^node +(?:--input-type=module +)?-e +(?:"[^"\\$`\r\n]+"|'[^'\r\n]+')$/;
  const install = /^(?:corepack )?p?npm (?:install|add)(?: [@/\w.-]+)*$/;
  if (!last || !commands.every((part, index) => install.test(part) || (index === 0 && nodeCheck.test(part)))) {
    return;
  }
  if (/^(?:corepack )?(?:npm|pnpm|yarn)(?: run)? (?:build|verify)$/.test(last)
    || /^(?:[./\w-]+\/)?rspack build(?: --config rspack.studio.config.mjs)?$/.test(last)) {
    return [...commands, last];
  }
}
