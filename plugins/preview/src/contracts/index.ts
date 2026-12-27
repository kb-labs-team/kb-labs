import { isReservedPreviewPort } from './ports.js';
import { createErrorEnvelope } from '@kb-labs/sdk';

export const PREVIEW_BASE_PATH = '/v1/plugins/preview' as const;

export const PREVIEW_ROUTES = {
  TUNNELS: '/tunnels',
  TUNNEL_BY_ID: '/tunnels/:tunnelId',
} as const;

export const PREVIEW_DEFAULT_HOST = '127.0.0.1' as const;
export const PREVIEW_DEFAULT_TTL_MINUTES = 60 as const;
export const PREVIEW_MIN_TTL_MINUTES = 5 as const;
export const PREVIEW_MAX_TTL_MINUTES = 1440 as const;
export const PREVIEW_DEFAULT_DOMAIN = 'preview.kb.local' as const;
export const PREVIEW_CACHE_PREFIX = 'preview:' as const;

export type PreviewTunnelStatus = 'active' | 'expired' | 'stopped';

export interface PreviewTunnel {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly subdomain: string;
  readonly url: string;
  readonly targetHost: string;
  readonly targetPort: number;
  readonly path: string;
  readonly status: PreviewTunnelStatus;
  readonly ttlMinutes: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly stoppedAt?: string;
}

export interface StartPreviewInput {
  readonly port: number;
  readonly ttlMinutes?: number;
  readonly name?: string;
  readonly host?: string;
  readonly path?: string;
  readonly previewDomain?: string;
  readonly studioDomain?: string;
  readonly requireStudioDomain?: boolean;
}

export interface ValidatedStartPreviewInput {
  readonly port: number;
  readonly host: string;
  readonly ttlMinutes: number;
  readonly name: string;
  readonly path: string;
  readonly previewDomain: string;
}

export interface PreviewValidationIssue {
  readonly field: keyof StartPreviewInput;
  readonly message: string;
}

export type PreviewValidationErrorCode =
  | 'KB_RUNTIME_INPUT_INVALID'
  | 'KB_HOST_EXPOSURE_REFUSED';

export class PreviewValidationError extends Error {
  readonly code: PreviewValidationErrorCode;
  readonly issues: readonly PreviewValidationIssue[];
  readonly envelope: ReturnType<typeof createErrorEnvelope>;

  constructor(
    code: PreviewValidationErrorCode,
    message: string,
    issues: readonly PreviewValidationIssue[],
  ) {
    super(message);
    this.name = 'PreviewValidationError';
    this.code = code;
    this.issues = issues;
    this.envelope = createErrorEnvelope(code, {
      message,
      ...(issues[0] ? { details: { field: issues[0].field } } : {}),
    });
  }
}

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return true;
  }
  return IPV4_LOOPBACK_PATTERN.test(host);
}

export function normalizeDomain(rawDomain: string): string {
  return rawDomain.trim().toLowerCase().replace(/\.+$/, '');
}

export function isValidDomainName(rawDomain: string): boolean {
  const domain = normalizeDomain(rawDomain);
  if (!domain || domain.length > 253 || !domain.includes('.')) {
    return false;
  }
  return domain.split('.').every((label) => DOMAIN_LABEL_PATTERN.test(label));
}

const COMPOUND_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'co.jp',
  'com.br',
  'com.cn',
  'co.in',
  'co.kr',
  'com.sg',
  'github.io',
  'gitlab.io',
  'vercel.app',
  'pages.dev',
  'netlify.app',
  'trycloudflare.com',
  'ngrok-free.app',
  'ngrok.io',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'azurewebsites.net',
  'cloudfront.net',
  'herokuapp.com',
  'web.app',
  'firebaseapp.com',
  'workers.dev',
  'localhost.localdomain',
]);

function registrableDomainOf(hostname: string): string {
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length <= 2) {
    return labels.join('.');
  }
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (COMPOUND_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

export function domainsCollide(previewDomain: string, studioDomain: string): boolean {
  const normalizedPreview = normalizeDomain(previewDomain);
  const normalizedStudio = normalizeDomain(studioDomain);
  if (!normalizedPreview || !normalizedStudio) {
    return false;
  }
  return (
    normalizedPreview === normalizedStudio ||
    normalizedPreview.endsWith(`.${normalizedStudio}`) ||
    normalizedStudio.endsWith(`.${normalizedPreview}`) ||
    registrableDomainOf(normalizedPreview) === registrableDomainOf(normalizedStudio)
  );
}

export function buildPreviewUrl(subdomain: string, previewDomain: string): string {
  const normalizedSubdomain = subdomain.trim().toLowerCase();
  const normalizedDomain = normalizeDomain(previewDomain);
  if (!DOMAIN_LABEL_PATTERN.test(normalizedSubdomain)) {
    throw new PreviewValidationError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid preview subdomain "${subdomain}".`,
      [{ field: 'name', message: 'Subdomain must be a valid DNS label.' }],
    );
  }
  if (!isValidDomainName(normalizedDomain)) {
    throw new PreviewValidationError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid preview domain "${previewDomain}".`,
      [{ field: 'previewDomain', message: 'Preview domain must be a valid hostname.' }],
    );
  }
  return `https://${normalizedSubdomain}.${normalizedDomain}`;
}

export function validateStartPreviewInput(input: StartPreviewInput): ValidatedStartPreviewInput {
  const issues: PreviewValidationIssue[] = [];
  let hasExposureViolation = false;

  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    issues.push({
      field: 'port',
      message: 'Port must be an integer between 1 and 65535.',
    });
  } else if (isReservedPreviewPort(input.port)) {
    hasExposureViolation = true;
    issues.push({
      field: 'port',
      message: 'This port is reserved for an internal platform or database service.',
    });
  }

  const host = (input.host ?? PREVIEW_DEFAULT_HOST).trim().toLowerCase();
  if (!isLoopbackHost(host)) {
    hasExposureViolation = true;
    issues.push({
      field: 'host',
      message: 'Preview tunnels may only target loopback addresses (127.0.0.1, localhost, ::1).',
    });
  }

  const ttlMinutes = input.ttlMinutes ?? PREVIEW_DEFAULT_TTL_MINUTES;
  if (
    !Number.isInteger(ttlMinutes) ||
    ttlMinutes < PREVIEW_MIN_TTL_MINUTES ||
    ttlMinutes > PREVIEW_MAX_TTL_MINUTES
  ) {
    issues.push({
      field: 'ttlMinutes',
      message: `TTL must be an integer between ${PREVIEW_MIN_TTL_MINUTES} and ${PREVIEW_MAX_TTL_MINUTES} minutes.`,
    });
  }

  const rawName = input.name?.trim();
  const name = rawName && rawName.length > 0 ? rawName : `preview-${input.port}`;
  if (name.length > 64) {
    issues.push({
      field: 'name',
      message: 'Name must be 64 characters or fewer.',
    });
  }

  const rawPath = input.path?.trim();
  const path = rawPath && rawPath.length > 0 ? rawPath : '/';
  if (!path.startsWith('/') || /\s/.test(path)) {
    issues.push({
      field: 'path',
      message: 'Path must start with "/" and contain no whitespace.',
    });
  }

  const previewDomain = normalizeDomain(input.previewDomain ?? PREVIEW_DEFAULT_DOMAIN);
  if (!isValidDomainName(previewDomain)) {
    issues.push({
      field: 'previewDomain',
      message: 'Preview domain must be a valid DNS hostname without protocol or path.',
    });
  }

  if (input.studioDomain !== undefined && input.studioDomain.trim().length > 0) {
    const studioDomain = normalizeDomain(input.studioDomain);
    if (!isValidDomainName(studioDomain)) {
      issues.push({
        field: 'studioDomain',
        message: 'Studio domain must be a valid DNS hostname.',
      });
    } else if (isValidDomainName(previewDomain) && domainsCollide(previewDomain, studioDomain)) {
      hasExposureViolation = true;
      issues.push({
        field: 'previewDomain',
        message: `Preview domain "${previewDomain}" must be isolated from Studio domain "${studioDomain}".`,
      });
    }
  } else if (input.requireStudioDomain) {
    hasExposureViolation = true;
    issues.push({
      field: 'studioDomain',
      message: 'Studio domain must be configured to enforce preview domain isolation.',
    });
  }

  if (issues.length > 0) {
    throw new PreviewValidationError(
      hasExposureViolation ? 'KB_HOST_EXPOSURE_REFUSED' : 'KB_RUNTIME_INPUT_INVALID',
      issues.map((issue) => `${issue.field}: ${issue.message}`).join(' '),
      issues,
    );
  }

  return {
    port: input.port,
    host,
    ttlMinutes,
    name,
    path,
    previewDomain,
  };
}
