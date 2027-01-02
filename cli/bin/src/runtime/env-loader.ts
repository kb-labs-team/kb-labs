/**
 * Загрузка переменных окружения из .env файла
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

const MAX_DOTENV_BYTES = 256 * 1024;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const BLOCKED_DOTENV_PREFIXES = [
  'NODE_',
  'LD_',
  'DYLD_',
  'GIT_',
  'NPM_CONFIG_',
  'PNPM_',
  'SSL_',
  'CURL_',
] as const;

const BLOCKED_DOTENV_EXACT = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'PROMPT_COMMAND',
  'IFS',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PERL5LIB',
  'PERL5OPT',
  'RUBYLIB',
  'RUBYOPT',
  'JAVA_TOOL_OPTIONS',
  'OPENSSL_CONF',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'SOCKS_PROXY',
  'GLOBAL_AGENT_HTTP_PROXY',
  'XDG_CONFIG_HOME',
  'KB_SECURED_MODE',
  'KB_PLATFORM_ADAPTERS',
  'KB_HOME',
  'KB_PLATFORM_ROOT',
  'KB_PROJECT_ROOT',
  'KB_GATEWAY_URL',
  'KB_API_TOKEN',
  'KB_AUTH_SECRET',
  'KB_RUNTIME_TOKEN',
  'KB_PROJECT_RUNTIME_TOKEN',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_PLATFORM_SOCKET_TOKEN',
  'KB_RAW_CONFIG_JSON',
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
  'SOPS_AGE_KEY',
  'SOPS_AGE_KEY_FILE',
]);

export function isBlockedDotenvKey(key: string): boolean {
  if (!ENV_KEY_PATTERN.test(key)) {
    return true;
  }
  const upper = key.toUpperCase();
  if (BLOCKED_DOTENV_EXACT.has(upper) || upper.endsWith('_INTERNAL_SECRET')) {
    return true;
  }
  return BLOCKED_DOTENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function readRegularDotenvFile(envPath: string): string | undefined {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(envPath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DOTENV_BYTES) {
      return undefined;
    }
    const maxRead = MAX_DOTENV_BYTES + 1;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes < maxRead) {
      const buf = Buffer.allocUnsafe(Math.min(16 * 1024, maxRead - totalBytes));
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > MAX_DOTENV_BYTES) {
        return undefined;
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, totalBytes).toString('utf-8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Загружает переменные окружения из .env файла в target env (по умолчанию process.env)
 * Не перезаписывает существующие переменные
 */
export function loadEnvFile(cwd: string, options?: { env?: NodeJS.ProcessEnv }): void {
  const targetEnv = options?.env ?? process.env;
  const envPath = join(cwd, '.env');
  const content = readRegularDotenvFile(envPath);
  if (content === undefined) {
    return;
  }

  try {
    const lines = content.split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      
      // Пропускаем комментарии и пустые строки
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }

      // Парсим KEY=VALUE
      const equalIndex = trimmed.indexOf('=');
      if (equalIndex === -1) {
        continue;
      }

      const key = trimmed.substring(0, equalIndex).trim();
      const value = trimmed.substring(equalIndex + 1).trim();

      // Убираем кавычки если есть
      const unquotedValue = value
        .replace(/^["'](.*)["']$/, '$1')
        .replace(/^`(.*)`$/, '$1');

      // Устанавливаем только разрешенные переменные, если они еще не установлены
      if (key && !isBlockedDotenvKey(key) && !(key in targetEnv)) {
        targetEnv[key] = unquotedValue;
      }
    }
  } catch (_error) {
    // Молча игнорируем ошибки загрузки .env
    // Это не критично для работы CLI
  }
}

