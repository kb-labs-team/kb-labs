/**
 * kb auth login — Authenticate CLI with Gateway.
 *
 * Supports:
 * - Machine identity (`--client-id` / `--client-secret` -> `~/.kb/credentials.json`)
 * - Human credentials (`--email` or `--provider` / `--username` / `--otp` / `--field` -> `~/.kb/session.json`)
 * - RFC 8252 Loopback Browser SSO (`--sso [--provider <id>]` -> `~/.kb/session.json`)
 * - RFC 8628 Headless Device Flow (`--device [--provider <id>]` -> `~/.kb/session.json`)
 * - Personal Access Token (`--token-stdin` -> `~/.kb/tokens.json`, zero argv exposure)
 * - Owner session step-up (`--step-up` -> `POST /auth/reauthenticate`)
 */

import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import {
  defineSystemCommand,
  throwSystemCataloguedError,
  throwSystemCommandError,
  type CommandResult,
} from '@kb-labs/shared-command-kit';
import type { ProviderPublicDescriptor } from '@kb-labs/core-contracts';
import { AuthSessionOwner } from '@kb-labs/sdk/gateway';
import { resolveActiveGateway } from '@kb-labs/cli-runtime/gateway';
import { toErrorEnvelope } from '@kb-labs/core-platform';
import { getContextCwd } from '@kb-labs/shared-cli-ui';
import type { PluginContextV3 } from '@kb-labs/plugin-contracts';
import { promptForPassword, readPasswordFromStdin } from './password-input.js';

export type CliLoginFlowKind = 'sso' | 'device' | 'email-password' | 'credentials';

export interface CliLoginFlowOption {
  readonly providerId: string;
  readonly label: string;
  readonly flow: CliLoginFlowKind;
  readonly descriptor: ProviderPublicDescriptor;
}

export type CliLoginStrategy =
  | { readonly kind: 'execute'; readonly option: CliLoginFlowOption }
  | { readonly kind: 'pick'; readonly options: CliLoginFlowOption[] }
  | { readonly kind: 'non-interactive-error'; readonly message: string }
  | {
      readonly kind: 'unavailable';
      readonly message: string;
      readonly indeterminateProviders: string[];
    }
  | { readonly kind: 'no-compatible-flow'; readonly message: string };

export interface SelectCliLoginStrategyEnv {
  readonly isTTY: boolean;
  readonly json?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

function isHeadlessTerminal(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return Boolean(
    env.SSH_CONNECTION || (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY),
  );
}

function hasFlow(desc: ProviderPublicDescriptor, flow: 'redirect' | 'credentials' | 'request'): boolean {
  if (Array.isArray(desc.flows) && desc.flows.length > 0) {
    return desc.flows.includes(flow);
  }
  if (flow === 'redirect') {
    return desc.kind === 'redirect';
  }
  if (flow === 'credentials') {
    return desc.kind === 'credentials' || desc.kind === 'password';
  }
  return desc.kind === 'request';
}

function resolveOptionForDescriptor(
  desc: ProviderPublicDescriptor,
  headless: boolean,
): CliLoginFlowOption | null {
  const supportsRedirect = hasFlow(desc, 'redirect');
  const supportsCredentials = hasFlow(desc, 'credentials');
  const supportsLoopback = desc.supportsCliLoopback !== false;
  const supportsDevice = desc.supportsCliDevice !== false;
  const label = desc.label ?? desc.id;

  if (headless) {
    if (supportsRedirect && supportsDevice) {
      return { providerId: desc.id, label, flow: 'device', descriptor: desc };
    }
    if (supportsCredentials) {
      return {
        providerId: desc.id,
        label,
        flow: desc.id === 'email-password' || desc.kind === 'password' ? 'email-password' : 'credentials',
        descriptor: desc,
      };
    }
    return null;
  }

  // Desktop TTY: prefer redirect loopback -> redirect device -> composable credentials -> password
  if (supportsRedirect && supportsLoopback) {
    return { providerId: desc.id, label, flow: 'sso', descriptor: desc };
  }
  if (supportsRedirect && supportsDevice) {
    return { providerId: desc.id, label, flow: 'device', descriptor: desc };
  }
  if (supportsCredentials) {
    return {
      providerId: desc.id,
      label,
      flow: desc.id === 'email-password' || desc.kind === 'password' ? 'email-password' : 'credentials',
      descriptor: desc,
    };
  }
  return null;
}

/**
 * Pure descriptor-driven CLI `kb auth login` decision table (Plan v7 §5.5, rows 2–9).
 */
export function selectCliLoginStrategy(
  descriptors: readonly ProviderPublicDescriptor[],
  runtime: SelectCliLoginStrategyEnv,
): CliLoginStrategy {
  if (!runtime.isTTY || runtime.json) {
    return {
      kind: 'non-interactive-error',
      message:
        'Non-interactive terminal requires an explicit auth flag: --sso, --device, --email, --provider, --token-stdin, or --client-id/--client-secret.',
    };
  }

  const indeterminateProviders: string[] = [];
  const operational: ProviderPublicDescriptor[] = [];
  for (const desc of descriptors) {
    const state = desc.operationalState ?? 'operational';
    if (state === 'operational') {
      operational.push(desc);
    } else if (state === 'indeterminate') {
      indeterminateProviders.push(desc.label ?? desc.id);
    }
  }

  if (operational.length === 0) {
    const warning =
      indeterminateProviders.length > 0
        ? ` Provider status could not be determined for: ${indeterminateProviders.join(', ')}.`
        : '';
    return {
      kind: 'unavailable',
      indeterminateProviders,
      message: `No operational authentication providers are available on this Gateway.${warning} Retry later or sign in using --token-stdin.`,
    };
  }

  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const headless = isHeadlessTerminal(env, platform);

  const ssoOptions: CliLoginFlowOption[] = [];
  const credOptions: CliLoginFlowOption[] = [];
  for (const desc of operational) {
    const option = resolveOptionForDescriptor(desc, headless);
    if (!option) {
      continue;
    }
    if (option.flow === 'sso' || option.flow === 'device') {
      ssoOptions.push(option);
    } else {
      credOptions.push(option);
    }
  }

  const ordered = [...ssoOptions, ...credOptions];
  if (ordered.length === 0) {
    return {
      kind: 'no-compatible-flow',
      message:
        'No CLI-compatible authentication providers are available on this Gateway. Sign in via browser and pipe a token with --token-stdin.',
    };
  }
  if (ordered.length === 1) {
    return { kind: 'execute', option: ordered[0]! };
  }
  return { kind: 'pick', options: ordered };
}

type LoginFlags = {
  'gateway-url': { type: 'string'; description: string };
  'client-id': { type: 'string'; description: string };
  'client-secret': { type: 'string'; secret: true; description: string };
  email: { type: 'string'; description: string };
  password: { type: 'string'; secret: true; description: string };
  'password-stdin': { type: 'boolean'; description: string };
  provider: { type: 'string'; description: string };
  username: { type: 'string'; description: string };
  otp: { type: 'string'; secret: true; description: string };
  field: { type: 'array'; items: 'string'; description: string };
  sso: { type: 'boolean'; description: string };
  device: { type: 'boolean'; description: string };
  'token-stdin': { type: 'boolean'; description: string };
  'step-up': { type: 'boolean'; description: string };
  json: { type: 'boolean'; description: string };
};

type LoginResult = CommandResult & {
  gatewayUrl: string;
  expiresIn: number;
  handle?: string;
  userId?: string;
  email?: string;
  username?: string;
  providerId?: string;
  tenantId?: string;
  tokenSaved?: boolean;
  stepUp?: boolean;
};

export const authLogin = defineSystemCommand<LoginFlags, LoginResult>({
  name: 'login',
  scope: 'platform',
  authProtection: 'public',
  jsonTest: { noSafeValidPath: 'This command creates an authentication session.' },
  description: 'Authenticate CLI with Gateway',
  longDescription:
    'Machine identity: exchange --client-id/--client-secret for JWT tokens, saved to ' +
    '~/.kb/credentials.json. Use "kb auth register" to create credentials first. ' +
    'Human identity: authenticate via --email/--password-stdin, custom --provider credentials, ' +
    'RFC 8252 browser --sso, RFC 8628 headless --device, or Personal Access Token --token-stdin.',
  category: 'auth',
  examples: [
    'kb auth login --gateway-url <gateway-url> --client-id clt_xxx --client-secret cs_xxx',
    'kb auth login --gateway-url <gateway-url> --email admin@example.com',
    'kb auth login --gateway-url <gateway-url> --email admin@example.com --password-stdin < password.txt',
    'kb auth login --gateway-url <gateway-url> --provider corp-ldap --username ivanov.i --password-stdin',
    'kb auth login --gateway-url <gateway-url> --sso --provider corp-sso',
    'kb auth login --gateway-url <gateway-url> --device --provider corp-sso',
    'kb auth login --gateway-url <gateway-url> --token-stdin < pat.txt',
    'kb auth login --gateway-url https://gateway.example.com --client-id clt_xxx --client-secret cs_xxx --json',
  ],
  flags: {
    'gateway-url': { type: 'string', description: 'Gateway server URL' },
    'client-id': { type: 'string', description: 'Client ID from service account registration' },
    'client-secret': { type: 'string', secret: true, description: 'Client Secret from service account registration' },
    email: { type: 'string', description: 'Email for human (admin) login' },
    password: { type: 'string', secret: true, description: 'Password for human (admin) login' },
    'password-stdin': { type: 'boolean', description: 'Read the human password from stdin' },
    provider: { type: 'string', description: 'Authentication provider ID (for example corp-ldap or corp-sso)' },
    username: { type: 'string', description: 'Username for directory or custom credential providers' },
    otp: { type: 'string', secret: true, description: 'One-time passcode for multi-factor credential providers' },
    field: { type: 'array', items: 'string', description: 'Additional non-secret provider credential field as key=value (repeatable)' },
    sso: { type: 'boolean', description: 'Sign in via browser SSO using an RFC 8252 loopback callback' },
    device: { type: 'boolean', description: 'Sign in via RFC 8628 headless device authorization code' },
    'token-stdin': { type: 'boolean', description: 'Read a Personal Access Token (kbl_pat_*) from stdin' },
    'step-up': { type: 'boolean', description: 'Reauthenticate the active human CLI session for Owner step-up operations' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  // eslint-disable-next-line sonarjs/cognitive-complexity
  async handler(ctx, argv, flags) {
    if (argv.length > 0) {
      throwSystemCommandError(
        'Unexpected positional arguments passed to `kb auth login`. Never pass tokens or passwords as positional arguments.',
        'Run `kb auth login --help` to review valid flags, then retry.',
      );
    }

    const gatewayUrl = await resolveLoginGatewayUrl(ctx, flags);
    validateExclusiveModes(flags);

    if (flags['password-stdin'] && flags.password) {
      throwSystemCommandError('Choose either --password or --password-stdin.', 'Run `kb auth login --help` and retry with one password source.');
    }

    // 1. Personal Access Token via stdin (`S-398.5`)
    if (flags['token-stdin']) {
      return tokenStdinLogin(ctx, flags, gatewayUrl);
    }

    // 2. RFC 8252 Loopback Browser SSO (`S-398.4`, `S-398.11`)
    if (flags.sso) {
      return ssoLoopbackLogin(ctx, flags, gatewayUrl);
    }

    // 3. RFC 8628 Headless Device Flow (`S-398.12`)
    if (flags.device) {
      return deviceFlowLogin(ctx, flags, gatewayUrl);
    }

    const extraFields = parseDynamicFields(flags.field);
    const hasCustomProviderInputs = Boolean(
      flags.provider || flags.username || flags.otp || Object.keys(extraFields).length > 0,
    );

    // 4. Owner session step-up (`S-209.3`)
    if (flags['step-up']) {
      return stepUpSession(ctx, flags, gatewayUrl, extraFields);
    }

    // 5. Custom provider or human credentials login (`S-398.17` & legacy `--email`)
    const email = flags.email;
    if (hasCustomProviderInputs || email || flags['password-stdin'] || flags.password) {
      if (!email && !hasCustomProviderInputs) {
        throwSystemCommandError(
          'Provide --email (or --provider with --username/--field) when signing in with a password.',
          'Run `kb auth login --help` to review valid inputs and recovery steps, then retry.',
        );
      }

      const { password, otp } = await readSecretCredentials(gatewayUrl, flags);
      if (email && !hasCustomProviderInputs) {
        if (!password) {
          const passwordStdinCommand = `cat password.txt | kb auth login --gateway-url ${shellQuote(gatewayUrl)} --email ${shellQuote(email)} --password-stdin`;
          throwSystemCommandError('No password was provided for the human login.', passwordStdinCommand);
        }
        return humanLogin(ctx, flags, gatewayUrl, email, password);
      }

      const providerId = flags.provider ?? 'email-password';
      const credentials: Record<string, string> = {
        ...extraFields,
        ...(email ? { email } : {}),
        ...(flags.username ? { username: flags.username } : {}),
        ...(password ? { password } : {}),
        ...(otp ? { otp } : {}),
      };
      if (Object.keys(credentials).length === 0) {
        throwSystemCommandError(
          `No credentials were supplied for provider "${providerId}".`,
          'Supply --username / --email / --field and pipe secrets via --password-stdin.',
        );
      }
      return providerCredentialsLogin(ctx, flags, gatewayUrl, providerId, credentials);
    }

    // 6. Machine identity (`--client-id` / `--client-secret`)
    const clientId = flags['client-id'];
    const clientSecret = flags['client-secret'];
    if (clientId || clientSecret) {
      if (!clientId || !clientSecret) {
        throwSystemCommandError(
          'Provide both --client-id and --client-secret for machine identity login.',
          'Run `kb auth login --help` to review valid flags, then retry.',
        );
      }

      const owner = new AuthSessionOwner();
      let credentials: Awaited<ReturnType<AuthSessionOwner['loginMachine']>>;
      try {
        credentials = await owner.loginMachine(gatewayUrl, clientId, clientSecret);
      } catch (error) {
        reportLoginFailure(error);
      }
      const expiresIn = credentials.expiresAt - Date.now();

      if (!flags.json) {
        ctx.ui?.write?.(`Authenticated with Gateway at ${gatewayUrl}\n`);
        if (credentials.handle) { ctx.ui?.write?.(`Handle: ${credentials.handle}\n`); }
        ctx.ui?.write?.(`Token expires in ${Math.floor(expiresIn / 60000)} minutes (auto-refresh enabled).\n`);
      }

      return {
        gatewayUrl,
        expiresIn: Math.floor(expiresIn / 1000),
        ...(credentials.handle ? { handle: credentials.handle } : {}),
      };
    }

    // 7. Smart descriptor-driven bare `kb auth login` (Plan v7 §5.5 rows 2–9)
    return smartInteractiveLogin(ctx, flags, gatewayUrl);
  },
});

async function fetchPublicAuthProviders(gatewayUrl: string): Promise<ProviderPublicDescriptor[]> {
  const endpoint = `${gatewayUrl.replace(/\/+$/, '')}/api/auth/providers`;
  const res = await fetch(endpoint, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch auth providers (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as {
    providers?: ProviderPublicDescriptor[];
    data?: { providers?: ProviderPublicDescriptor[] };
  };
  const list = body?.data?.providers ?? body?.providers;
  return Array.isArray(list) ? list : [];
}

async function promptText(promptLabel: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(promptLabel)).trim();
  } finally {
    rl.close();
  }
}

async function executeSelectedOption(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
  option: CliLoginFlowOption,
): Promise<LoginResult> {
  if (option.flow === 'sso') {
    return ssoLoopbackLogin(ctx, { ...flags, provider: option.providerId }, gatewayUrl);
  }
  if (option.flow === 'device') {
    return deviceFlowLogin(ctx, { ...flags, provider: option.providerId }, gatewayUrl);
  }
  if (option.flow === 'email-password') {
    const email = await promptText('Email: ');
    const password = await promptForPassword(buildInteractivePasswordHint(gatewayUrl, { email }));
    if (!email || !password) {
      throwSystemCommandError(
        'Email and password are required.',
        buildInteractivePasswordHint(gatewayUrl, { email: email || 'user@example.com' }),
      );
    }
    return humanLogin(ctx, flags, gatewayUrl, email, password);
  }

  // Dynamic credentials schema prompt (`secret: true` masked via promptForPassword)
  const fields = option.descriptor.fields ?? [];
  const credentials: Record<string, string> = {};
  for (const field of fields) {
    const label = `${field.label || field.name}: `;
    const val = field.secret
      ? await promptForPassword(
          `Provide ${field.name} via --password-stdin or interactive prompt.`,
          label,
        )
      : await promptText(label);
    if (val) {
      credentials[field.name] = val;
    } else if (field.required !== false) {
      throwSystemCommandError(
        `Field "${field.name}" is required for provider "${option.providerId}".`,
        'Retry with explicit flags or pipe secrets via --password-stdin.',
      );
    }
  }
  return providerCredentialsLogin(ctx, flags, gatewayUrl, option.providerId, credentials);
}

async function smartInteractiveLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
): Promise<LoginResult> {
  if (!process.stdin.isTTY || flags.json) {
    throwSystemCommandError(
      'Non-interactive terminal requires an explicit auth flag: --sso, --device, --email, --provider, --token-stdin, or --client-id/--client-secret.',
      'Run `kb auth login --help` to review valid flags, then retry.',
    );
  }

  let descriptors: ProviderPublicDescriptor[];
  try {
    descriptors = await fetchPublicAuthProviders(gatewayUrl);
  } catch (err) {
    throwSystemCommandError(
      err instanceof Error ? err.message : 'Unable to discover authentication providers from Gateway.',
      `Verify Gateway reachability at ${gatewayUrl} or authenticate with --token-stdin.`,
    );
  }

  const strategy = selectCliLoginStrategy(descriptors, {
    isTTY: Boolean(process.stdin.isTTY),
    json: flags.json,
  });

  if (strategy.kind === 'non-interactive-error') {
    throwSystemCommandError(
      strategy.message,
      'Run `kb auth login --help` to review valid flags, then retry.',
    );
  }
  if (strategy.kind === 'unavailable' || strategy.kind === 'no-compatible-flow') {
    throwSystemCommandError(
      strategy.message,
      `Sign in via your browser at ${gatewayUrl} and run \`kb auth login --token-stdin\`.`,
    );
  }

  if (strategy.kind === 'execute') {
    return executeSelectedOption(ctx, flags, gatewayUrl, strategy.option);
  }

  ctx.ui?.write?.('Select an authentication method:\n');
  for (const [idx, option] of strategy.options.entries()) {
    const flowTag =
      option.flow === 'sso'
        ? 'Browser SSO'
        : option.flow === 'device'
          ? 'Device Code'
          : option.flow === 'email-password'
            ? 'Email & Password'
            : 'Credentials';
    ctx.ui?.write?.(`  ${idx + 1}. ${option.label} (${flowTag})\n`);
  }
  const choiceRaw = await promptText(`Choice [1-${strategy.options.length}]: `);
  const choiceIdx = Number.parseInt(choiceRaw, 10) - 1;
  const selected = Number.isInteger(choiceIdx) ? strategy.options[choiceIdx] : undefined;
  if (!selected) {
    throwSystemCommandError(
      `Invalid selection "${choiceRaw}".`,
      `Run \`kb auth login\` again and choose a number between 1 and ${strategy.options.length}.`,
    );
  }
  return executeSelectedOption(ctx, flags, gatewayUrl, selected);
}

async function resolveLoginGatewayUrl(
  ctx: PluginContextV3,
  flags: {
    'gateway-url'?: string;
    sso?: boolean;
    device?: boolean;
    'token-stdin'?: boolean;
    'step-up'?: boolean;
    provider?: string;
    username?: string;
  },
): Promise<string> {
  if (flags['gateway-url']) {
    return flags['gateway-url'];
  }
  try {
    const resolved = await resolveActiveGateway({ cwd: getContextCwd(ctx), env: process.env });
    if (resolved.gatewayUrl) {
      return resolved.gatewayUrl;
    }
  } catch {
    // Fall through to actionable error below.
  }
  const msg = 'Could not resolve an active Gateway URL. Pass --gateway-url <url>.';
  throwSystemCommandError(msg, 'Run `kb auth login --gateway-url https://<gateway-host>` or configure your active Gateway.');
}

function validateExclusiveModes(flags: {
  'client-id'?: string;
  'client-secret'?: string;
  email?: string;
  password?: string;
  'password-stdin'?: boolean;
  provider?: string;
  username?: string;
  otp?: string;
  field?: string[];
  sso?: boolean;
  device?: boolean;
  'token-stdin'?: boolean;
  'step-up'?: boolean;
}): void {
  const hasMachine = Boolean(flags['client-id'] || flags['client-secret']);
  const hasSecretCredentials = Boolean(
    flags.email || flags.username || flags.password || flags['password-stdin'] || flags.otp || (flags.field && flags.field.length > 0),
  );

  const exclusiveModes = [
    flags['token-stdin'] ? '--token-stdin' : null,
    flags.sso ? '--sso' : null,
    flags.device ? '--device' : null,
    flags['step-up'] ? '--step-up' : null,
    hasMachine ? '--client-id/--client-secret' : null,
  ].filter((item): item is string => item !== null);

  if (exclusiveModes.length > 1) {
    throwSystemCommandError(
      `Conflicting authentication modes: ${exclusiveModes.join(' and ')} cannot be combined.`,
      'Run `kb auth login --help` and choose a single authentication mode.',
    );
  }

  if ((flags['token-stdin'] || flags.sso || flags.device) && hasSecretCredentials) {
    const active = flags['token-stdin'] ? '--token-stdin' : flags.sso ? '--sso' : '--device';
    throwSystemCommandError(
      `${active} cannot be combined with credential flags (--email, --username, --password, --password-stdin, --otp, or --field).`,
      'Run `kb auth login --help` and retry with valid flags for the selected authentication mode.',
    );
  }
}

function parseDynamicFields(entries: string[] | undefined): Record<string, string> {
  if (!entries || entries.length === 0) {
    return {};
  }
  const fields: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    const key = separator > 0 ? entry.slice(0, separator).trim() : '';
    if (!key) {
      throwSystemCommandError(
        'Invalid --field entry: expected key=value format with a non-empty key.',
        'Pass repeatable non-secret fields as `--field key=value`.',
      );
    }
    const value = entry.slice(separator + 1);
    fields[key] = value;
  }
  return fields;
}

function parseStdinSecretLines(
  rawStdin: string,
  hasCustomProvider: boolean,
  existingOtp?: string,
): { password?: string; otp?: string } {
  const lines = rawStdin.split(/\r?\n/);
  const password = lines[0] ?? '';
  const secondLine = lines[1]?.trim() ?? '';
  const otp = existingOtp ?? (hasCustomProvider && secondLine.length > 0 ? secondLine : undefined);
  return {
    ...(password.length > 0 ? { password } : {}),
    ...(otp && otp.length > 0 ? { otp } : {}),
  };
}

function buildInteractivePasswordHint(
  gatewayUrl: string,
  flags: { email?: string; username?: string; provider?: string },
): string {
  const subjectFlag = flags.email
    ? `--email ${shellQuote(flags.email)}`
    : `--provider ${shellQuote(flags.provider ?? 'email-password')}${flags.username ? ` --username ${shellQuote(flags.username)}` : ''}`;
  return `cat password.txt | kb auth login --gateway-url ${shellQuote(gatewayUrl)} ${subjectFlag} --password-stdin`;
}

async function readSecretCredentials(
  gatewayUrl: string,
  flags: {
    email?: string;
    username?: string;
    provider?: string;
    password?: string;
    'password-stdin'?: boolean;
    otp?: string;
  },
): Promise<{ password?: string; otp?: string }> {
  if (flags.password) {
    return {
      password: flags.password,
      ...(flags.otp ? { otp: flags.otp } : {}),
    };
  }
  if (flags['password-stdin']) {
    const rawStdin = await readPasswordFromStdin();
    return parseStdinSecretLines(rawStdin, Boolean(flags.provider), flags.otp);
  }
  if (flags.email || flags.username || flags.provider) {
    const prompted = await promptForPassword(buildInteractivePasswordHint(gatewayUrl, flags));
    return {
      ...(prompted.length > 0 ? { password: prompted } : {}),
      ...(flags.otp ? { otp: flags.otp } : {}),
    };
  }
  return flags.otp ? { otp: flags.otp } : {};
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function reportLoginFailure(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'envelope' in error) {
    throwSystemCataloguedError(toErrorEnvelope(error.envelope));
  }
  throwSystemCommandError(
    'Gateway authentication failed. Check the Gateway URL and credentials, then retry.',
    'Run `kb auth login --help` to review valid inputs and recovery steps, then retry.',
  );
}

function tryOpenSystemBrowser(authorizeUrl: string): void {
  if (
    process.env.CI
    || process.env.KB_HEADLESS === '1'
    || process.env.KB_AUTH_NO_BROWSER === '1'
    || process.env.SSH_CONNECTION
  ) {
    return;
  }
  const command = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32'
      ? 'cmd'
      : 'xdg-open';
  const args = process.platform === 'win32'
    ? ['/c', 'start', '', authorizeUrl]
    : [authorizeUrl];
  try {
    const child = execFile(command, args, { windowsHide: true }, () => {
      // Best-effort browser open; URL is already printed for manual navigation.
    });
    child.unref?.();
  } catch {
    // Ignore missing desktop opener on headless systems.
  }
}

function formatSessionResult(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
  result: { credential: { userId?: string; email?: string; username?: string; providerId?: string; tenantId?: string }; expiresIn: number },
  extra: { stepUp?: boolean } = {},
): LoginResult {
  const { userId, email, username, providerId, tenantId } = result.credential;

  if (!flags.json) {
    ctx.ui?.write?.(
      extra.stepUp
        ? `Session step-up reauthentication succeeded at ${gatewayUrl}\n`
        : `Authenticated with Gateway at ${gatewayUrl}\n`,
    );
    if (email) {
      ctx.ui?.write?.(`Email: ${email}\n`);
    } else if (username) {
      ctx.ui?.write?.(`Username: ${username}\n`);
    } else if (userId) {
      ctx.ui?.write?.(`User ID: ${userId}\n`);
    }
    ctx.ui?.write?.(`Token expires in ${Math.floor(result.expiresIn / 60)} minutes (auto-refresh enabled).\n`);
  }

  return {
    gatewayUrl,
    expiresIn: result.expiresIn,
    ...(userId ? { userId } : {}),
    ...(email ? { email } : {}),
    ...(username ? { username } : {}),
    ...(providerId ? { providerId } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(extra.stepUp ? { stepUp: true } : {}),
  };
}

/** Legacy human (`--email` + password) login branch. */
async function humanLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
  email: string,
  password: string,
): Promise<LoginResult> {
  const owner = new AuthSessionOwner();
  let result: Awaited<ReturnType<AuthSessionOwner['loginSession']>>;
  try {
    result = await owner.loginSession(gatewayUrl, email, password);
  } catch (error) {
    reportLoginFailure(error);
  }
  return formatSessionResult(ctx, flags, gatewayUrl, result);
}

async function providerCredentialsLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
  providerId: string,
  credentials: Record<string, string>,
): Promise<LoginResult> {
  const owner = new AuthSessionOwner();
  let result: Awaited<ReturnType<AuthSessionOwner['loginWithProvider']>>;
  try {
    result = await owner.loginWithProvider(gatewayUrl, providerId, credentials);
  } catch (error) {
    reportLoginFailure(error);
  }
  return formatSessionResult(ctx, flags, gatewayUrl, result);
}

async function tokenStdinLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean },
  gatewayUrl: string,
): Promise<LoginResult> {
  const rawToken = (await readPasswordFromStdin()).trim();
  if (!rawToken) {
    throwSystemCommandError(
      'No Personal Access Token was provided on stdin.',
      `Pipe a kbl_pat_* token to \`kb auth login --gateway-url ${shellQuote(gatewayUrl)} --token-stdin\`.`,
    );
  }

  const owner = new AuthSessionOwner();
  let metadata: Awaited<ReturnType<AuthSessionOwner['loginApiToken']>>;
  try {
    metadata = await owner.loginApiToken(gatewayUrl, rawToken);
  } catch (error) {
    reportLoginFailure(error);
  }

  if (!flags.json) {
    ctx.ui?.write?.(`Authenticated with Gateway at ${gatewayUrl} using Personal Access Token.\n`);
    if (metadata.handle) {
      ctx.ui?.write?.(`Account: ${metadata.handle}\n`);
    }
  }

  return {
    gatewayUrl: metadata.gatewayUrl,
    expiresIn: 0,
    tokenSaved: true,
    ...(metadata.handle ? { handle: metadata.handle } : {}),
  };
}

async function ssoLoopbackLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean; provider?: string },
  gatewayUrl: string,
): Promise<LoginResult> {
  const owner = new AuthSessionOwner();
  let result: Awaited<ReturnType<AuthSessionOwner['loginSsoLoopback']>>;
  try {
    result = await owner.loginSsoLoopback(gatewayUrl, {
      ...(flags.provider ? { providerId: flags.provider } : {}),
      onAuthorizeUrl: (authorizeUrl) => {
        const notice = `Open this URL in your browser to authorize KB Labs CLI:\n  ${authorizeUrl}\n`;
        if (flags.json) {
          process.stderr.write(notice);
        } else {
          ctx.ui?.write?.(notice);
        }
      },
      openBrowser: (authorizeUrl) => {
        tryOpenSystemBrowser(authorizeUrl);
      },
    });
  } catch (error) {
    reportLoginFailure(error);
  }
  return formatSessionResult(ctx, flags, gatewayUrl, result);
}

async function deviceFlowLogin(
  ctx: PluginContextV3,
  flags: { json?: boolean; provider?: string },
  gatewayUrl: string,
): Promise<LoginResult> {
  const owner = new AuthSessionOwner();
  let result: Awaited<ReturnType<AuthSessionOwner['loginDeviceFlow']>>;
  try {
    result = await owner.loginDeviceFlow(gatewayUrl, {
      ...(flags.provider ? { providerId: flags.provider } : {}),
      onPrompt: (prompt) => {
        const notice = `To authorize KB Labs CLI, visit:\n  ${prompt.verificationUri}\nand enter code: ${prompt.userCode}\n`;
        if (flags.json) {
          process.stderr.write(notice);
        } else {
          ctx.ui?.write?.(notice);
        }
      },
    });
  } catch (error) {
    reportLoginFailure(error);
  }
  return formatSessionResult(ctx, flags, gatewayUrl, result);
}

async function stepUpSession(
  ctx: PluginContextV3,
  flags: {
    json?: boolean;
    email?: string;
    username?: string;
    provider?: string;
    password?: string;
    'password-stdin'?: boolean;
    otp?: string;
  },
  gatewayUrl: string,
  extraFields: Record<string, string>,
): Promise<LoginResult> {
  const { password, otp } = await readSecretCredentials(gatewayUrl, {
    ...flags,
    provider: flags.provider ?? 'email-password',
  });
  const credentials: Record<string, string> = {
    ...extraFields,
    ...(flags.email ? { email: flags.email } : {}),
    ...(flags.username ? { username: flags.username } : {}),
    ...(password ? { password } : {}),
    ...(otp ? { otp } : {}),
  };

  const owner = new AuthSessionOwner();
  let result: Awaited<ReturnType<AuthSessionOwner['reauthenticateSession']>>;
  try {
    result = await owner.reauthenticateSession(gatewayUrl, credentials, flags.provider);
  } catch (error) {
    reportLoginFailure(error);
  }
  return formatSessionResult(ctx, flags, gatewayUrl, result, { stepUp: true });
}
