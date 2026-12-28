/**
 * @module @kb-labs/adapters-telegram/manifest
 */

import type { AdapterManifest } from '@kb-labs/sdk/adapters';

export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'telegram-notifier',
  name: 'Telegram Notifier',
  version: '2.123.0',
  description: 'Sends platform notifications to a Telegram chat via Bot API',
  author: 'KB Labs Team',
  license: 'KBPL-1.1',
  type: 'extension',
  implements: 'INotifierChannel',
  networkRequired: true,
  channelType: 'telegram',
  capabilities: {
    streaming: false,
  },
  configSchema: {
    botToken: {
      type: 'string',
      secret: true,
      env: 'TELEGRAM_BOT_TOKEN',
      description: 'Telegram Bot API token (from @BotFather)',
    },
    chatId: {
      type: 'string',
      description: 'Target chat/group/channel ID. Group IDs are negative, e.g. "-1001234567890"',
    },
  },
};
