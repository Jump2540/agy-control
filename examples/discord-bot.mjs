/**
 * Standalone Discord Bot example connecting Discord `!agy <command>` messages
 * to AGY Control Gateway over REST API + SSE.
 *
 * Usage:
 *   $env:DISCORD_BOT_TOKEN = "your-discord-bot-token"
 *   $env:AGY_GATEWAY_TOKEN = "agy_..."
 *   $env:AGY_GATEWAY_URL   = "http://127.0.0.1:3000"
 *   node examples/discord-bot.mjs
 */
import { AgyControlClient } from '../dist/sdk.mjs';
import { DiscordBotAdapter } from '../dist/discord-adapter.mjs';

const botToken = process.env.DISCORD_BOT_TOKEN;
const gatewayToken = process.env.AGY_GATEWAY_TOKEN;
const gatewayUrl = process.env.AGY_GATEWAY_URL || 'http://127.0.0.1:3000';

if (!botToken || !gatewayToken) {
  console.error('Missing DISCORD_BOT_TOKEN or AGY_GATEWAY_TOKEN env vars.');
  process.exit(1);
}

const client = new AgyControlClient({ baseUrl: gatewayUrl, token: gatewayToken });

const bot = new DiscordBotAdapter({
  botToken,
  executor: client,
  prefix: process.env.DISCORD_COMMAND_PREFIX || '!agy',
  allowedUserIds: (process.env.DISCORD_ALLOWED_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  allowedChannelIds: (process.env.DISCORD_ALLOWED_CHANNEL_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
});

await bot.start();
console.log('Discord bot connected to AGY Control Gateway:', gatewayUrl);
