import { startGatewayServer } from './http-server.js';
import { DiscordBotAdapter } from '../integrations/discord-bot.js';
import { maskToken } from '../integrations/store.js';

async function main() {
  process.env.AGY_IS_GATEWAY = '1';
  const gw = await startGatewayServer();
  const info = await gw.engine.getIntegrationsData();
  const gwCfg = info.gateway;
  console.log(`AGY Control Gateway bound to ${gw.host}:${gw.port}`);
  if (gw.forwardPort) {
    console.log(`- Forward Socket: ${gw.host}:${gw.forwardPort} (port-forward ready)`);
  }
  console.log(`- Local App:      ${gw.baseUrl}/`);
  for (const lanIp of gwCfg.lanAddresses ?? []) {
    console.log(`- LAN App:        http://${lanIp}:${gw.port}/`);
  }
  console.log(
    `- Port Forward:   external :${gwCfg.externalPort ?? 25569} -> internal :${gw.forwardPort ?? gw.port}` +
      (gwCfg.externalUrl ? ` (${gwCfg.externalUrl}/)` : ''),
  );
  console.log(`- REST API:       ${gw.baseUrl}/api/v1`);
  console.log(`- SSE Events:     ${gw.baseUrl}/api/v1/events`);
  console.log(`- Command Router: ${gw.baseUrl}/api/v1/commands`);
  console.log(`- Streamable MCP: ${gw.baseUrl}/mcp`);
  console.log(`- Auth Token:     ${maskToken(gw.token)}`);

  // Optionally start Discord Bot Adapter when DISCORD_BOT_TOKEN is provided
  let discordBot: DiscordBotAdapter | null = null;
  const discordToken = process.env.DISCORD_BOT_TOKEN?.trim();
  if (discordToken) {
    const allowedUserIds = (process.env.DISCORD_ALLOWED_USER_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allowedChannelIds = (process.env.DISCORD_ALLOWED_CHANNEL_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    discordBot = new DiscordBotAdapter({
      botToken: discordToken,
      executor: gw.engine,
      prefix: process.env.DISCORD_COMMAND_PREFIX?.trim() || '!agy',
      allowedUserIds,
      allowedChannelIds,
    });
    await discordBot.start();
  }

  const shutdown = () => {
    discordBot?.stop();
    void gw.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('AGY Control Gateway failed:', err);
  process.exit(1);
});
