export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://kblabs.dev').replace(/\/$/, '');
export const DOCS_URL = (process.env.NEXT_PUBLIC_DOCS_URL ?? 'https://docs.kblabs.dev').replace(/\/$/, '');
export const DEMO_URL = (process.env.NEXT_PUBLIC_DEMO_URL ?? 'https://demo.kblabs.dev').replace(/\/$/, '');
export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'https://api.kblabs.dev').replace(/\/$/, '');
export const SITE_NAME = 'KB Labs';

export const INSTALL_SCRIPT_URL = `${SITE_URL}/install.sh`;
export const GITHUB_URL = 'https://github.com/kb-labs-team/kb-labs';
export const GITHUB_DISCUSSIONS_URL = 'https://github.com/kb-labs-team/kb-labs/discussions';
export const GITHUB_RELEASES_URL = 'https://github.com/kb-labs-team/kb-labs/releases/latest';
export const GITHUB_TELEMETRY_SOURCE_URL =
  'https://github.com/kb-labs-team/kb-labs/blob/master/tools/kb-create/v2/telemetry/telemetry.go';
export const CODESPACES_URL = 'https://codespaces.new/kb-labs-team/kb-labs?quickstart=1';
export const NPM_ORG_URL = 'https://www.npmjs.com/org/kb-labs';
export const DISCORD_URL = 'https://discord.gg/kblabs';
export const X_URL = 'https://x.com/kblabs_dev';
export const FOUNDER_GITHUB_URL = 'https://github.com/KirillBaranov';
export const FOUNDER_TELEGRAM_URL = 'https://t.me/kirill_baranov_official';
export const EMAIL_DOMAIN = (process.env.NEXT_PUBLIC_EMAIL_DOMAIN ?? 'kblabs.dev').trim();
export const HELLO_EMAIL = `hello@${EMAIL_DOMAIN}`;
export const FOUNDER_EMAIL = `kirill@${EMAIL_DOMAIN}`;
export const SALES_EMAIL = `sales@${EMAIL_DOMAIN}`;
export const SUPPORT_EMAIL = `support@${EMAIL_DOMAIN}`;
export const PARTNERS_EMAIL = `partners@${EMAIL_DOMAIN}`;
export const PRESS_EMAIL = `press@${EMAIL_DOMAIN}`;
export const SECURITY_EMAIL = `security@${EMAIL_DOMAIN}`;
export const PRIVACY_EMAIL = `privacy@${EMAIL_DOMAIN}`;
export const LEGAL_EMAIL = `legal@${EMAIL_DOMAIN}`;
