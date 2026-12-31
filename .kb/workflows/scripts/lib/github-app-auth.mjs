// Zero-dependency GitHub App authentication helper for KB Labs Agent bot identity (S-440.10).
// Exchanges an RS256 App JWT for a short-lived repo-scoped installation token and passes
// credentials strictly via subprocess env (never argv or .git/config).
import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_GITHUB_APP_SLUG = 'kb-labs-agent';
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i;
const NUMERIC_ID_RE = /^[1-9]\d*$/;

const APP_CONFIG_KEYS = [
  'KB_AGENT_GITHUB_APP_ID',
  'KB_AGENT_GITHUB_APP_CLIENT_ID',
  'KB_AGENT_GITHUB_APP_INSTALLATION_ID',
  'KB_AGENT_GITHUB_APP_PRIVATE_KEY',
  'KB_AGENT_GITHUB_APP_PRIVATE_KEY_PATH',
];

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function hasAnyGitHubAppConfig(env = process.env) {
  return APP_CONFIG_KEYS.some((key) => {
    const val = env[key];
    return typeof val === 'string' && val.trim().length > 0;
  });
}

export function resolveBotIdentity(env = process.env, { botId } = {}) {
  const rawSlug = (env.KB_AGENT_GITHUB_APP_SLUG || DEFAULT_GITHUB_APP_SLUG).trim();
  const slug = SLUG_RE.test(rawSlug) ? rawSlug : DEFAULT_GITHUB_APP_SLUG;
  const login = `${slug}[bot]`;
  const candidateId = botId !== undefined && botId !== null ? String(botId).trim() : (env.KB_AGENT_GITHUB_APP_BOT_ID || '').trim();
  const resolvedBotId = NUMERIC_ID_RE.test(candidateId) ? candidateId : null;
  const email = resolvedBotId
    ? `${resolvedBotId}+${login}@users.noreply.github.com`
    : `${login}@users.noreply.github.com`;
  return {
    slug,
    login,
    name: login,
    email,
    botId: resolvedBotId,
  };
}

export function loadGitHubAppPrivateKey(env = process.env) {
  const inlineKey = typeof env.KB_AGENT_GITHUB_APP_PRIVATE_KEY === 'string'
    ? env.KB_AGENT_GITHUB_APP_PRIVATE_KEY.trim()
    : '';
  let pem = '';
  if (inlineKey) {
    pem = inlineKey.replaceAll('\\n', '\n').trim();
  } else {
    const keyPath = typeof env.KB_AGENT_GITHUB_APP_PRIVATE_KEY_PATH === 'string'
      ? env.KB_AGENT_GITHUB_APP_PRIVATE_KEY_PATH.trim()
      : '';
    if (!keyPath) {
      throw new Error(
        'Missing GitHub App private key. Set KB_AGENT_GITHUB_APP_PRIVATE_KEY or KB_AGENT_GITHUB_APP_PRIVATE_KEY_PATH.',
      );
    }
    if (!existsSync(keyPath)) {
      throw new Error(`GitHub App private key file not found at ${keyPath}.`);
    }
    pem = readFileSync(keyPath, 'utf8').trim();
  }

  if (!pem.includes('BEGIN') || !pem.includes('PRIVATE KEY')) {
    throw new Error('GitHub App private key does not contain a valid PEM private key block.');
  }
  return pem;
}

export function createGitHubAppJwt({
  appId,
  privateKeyPem,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const iss = typeof appId === 'string' || typeof appId === 'number' ? String(appId).trim() : '';
  if (!iss) {
    throw new Error('GitHub App ID or Client ID is required to sign JWT.');
  }
  if (!privateKeyPem || typeof privateKeyPem !== 'string') {
    throw new Error('GitHub App private key PEM is required to sign JWT.');
  }
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKeyPem));
  return `${signingInput}.${signature}`;
}

export function buildGitAuthEnv({
  baseEnv = process.env,
  remoteUrl,
  token,
  author,
} = {}) {
  const out = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
  };

  if (author && typeof author === 'object') {
    if (author.name) {
      out.GIT_AUTHOR_NAME = String(author.name);
      out.GIT_COMMITTER_NAME = String(author.name);
    }
    if (author.email) {
      out.GIT_AUTHOR_EMAIL = String(author.email);
      out.GIT_COMMITTER_EMAIL = String(author.email);
    }
  }

  if (token && typeof token === 'string') {
    out.GH_TOKEN = token;
    out.GITHUB_TOKEN = token;
    if (typeof remoteUrl === 'string' && remoteUrl.trim().length > 0) {
      try {
        const parsed = new URL(remoteUrl.trim());
        if (parsed.protocol === 'https:') {
          const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
          out.GIT_CONFIG_COUNT = '1';
          out.GIT_CONFIG_KEY_0 = `http.${parsed.origin}/.extraheader`;
          out.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
        }
      } catch {
        // Non-URL remote (e.g. local bare repo path or scp-style SSH): skip HTTP extraheader.
      }
    }
  }

  return out;
}

export async function resolveGitHubAppAuth({
  env = process.env,
  repo,
  fetchImpl = fetch,
} = {}) {
  if (!hasAnyGitHubAppConfig(env)) {
    return {
      mode: 'ambient',
      token: null,
      expiresAt: null,
      author: resolveBotIdentity(env),
    };
  }

  const appId = (env.KB_AGENT_GITHUB_APP_ID || env.KB_AGENT_GITHUB_APP_CLIENT_ID || '').trim();
  const installationId = (env.KB_AGENT_GITHUB_APP_INSTALLATION_ID || '').trim();
  if (!appId) {
    throw new Error(
      'Partial GitHub App config: set KB_AGENT_GITHUB_APP_ID (or KB_AGENT_GITHUB_APP_CLIENT_ID).',
    );
  }
  if (!NUMERIC_ID_RE.test(installationId)) {
    throw new Error(
      'Partial GitHub App config: KB_AGENT_GITHUB_APP_INSTALLATION_ID must be a positive integer.',
    );
  }

  const privateKeyPem = loadGitHubAppPrivateKey(env);
  const jwt = createGitHubAppJwt({ appId, privateKeyPem });
  const apiUrl = (env.KB_AGENT_GITHUB_API_URL || DEFAULT_GITHUB_API_URL).trim().replace(/\/+$/, '');
  const trimmedRepo = typeof repo === 'string' ? repo.trim() : '';

  const tokenRes = await fetchImpl(`${apiUrl}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'kb-labs-ci-auto-fix',
    },
    body: JSON.stringify(trimmedRepo ? { repositories: [trimmedRepo] } : {}),
  });

  if (!tokenRes.ok) {
    let statusText = '';
    try {
      const errBody = await tokenRes.text();
      statusText = errBody.slice(0, 200).replaceAll(jwt, '[redacted]');
    } catch {
      // Ignore body read error.
    }
    throw new Error(
      `GitHub App installation token exchange failed (HTTP ${tokenRes.status})${statusText ? `: ${statusText}` : ''}`,
    );
  }

  const data = await tokenRes.json();
  if (!data || typeof data.token !== 'string' || data.token.length === 0) {
    throw new Error('GitHub App installation token response did not contain a valid token.');
  }

  const baseIdentity = resolveBotIdentity(env);
  let resolvedBotId = baseIdentity.botId;

  if (!resolvedBotId) {
    try {
      const userRes = await fetchImpl(`${apiUrl}/users/${encodeURIComponent(baseIdentity.login)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${data.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'kb-labs-ci-auto-fix',
        },
      });
      if (userRes.ok) {
        const user = await userRes.json();
        if (user && user.id !== undefined && user.id !== null && NUMERIC_ID_RE.test(String(user.id))) {
          resolvedBotId = String(user.id);
        }
      }
    } catch {
      // Best-effort lookup; fall back to noreply email without numeric prefix.
    }
  }

  return {
    mode: 'github-app',
    token: data.token,
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : null,
    author: resolveBotIdentity(env, { botId: resolvedBotId }),
  };
}
