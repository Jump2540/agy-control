import type { CommandExecutionResult } from '../shared/types.js';

export interface CommandExecutor {
  executeCommand(command: string, source?: string): Promise<CommandExecutionResult>;
}

export interface DiscordBotOptions {
  botToken: string;
  executor: CommandExecutor;
  prefix?: string;
  allowedUserIds?: string[];
  allowedChannelIds?: string[];
  onLog?: (msg: string) => void;
}

interface GatewayPayload {
  op: number;
  d: unknown;
  s: number | null;
  t: string | null;
}

/**
 * Zero-dependency Discord Gateway & REST bot adapter.
 * Routes `!agy <cmd>` messages and Slash Command interactions to AGY Control.
 */
export class DiscordBotAdapter {
  private readonly botToken: string;
  private readonly executor: CommandExecutor;
  private readonly prefix: string;
  private readonly allowedUserIds: Set<string>;
  private readonly allowedChannelIds: Set<string>;
  private readonly log: (msg: string) => void;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private seq: number | null = null;
  private stopped = false;

  constructor(options: DiscordBotOptions) {
    this.botToken = options.botToken;
    this.executor = options.executor;
    this.prefix = options.prefix ?? '!agy';
    this.allowedUserIds = new Set(options.allowedUserIds ?? []);
    this.allowedChannelIds = new Set(options.allowedChannelIds ?? []);
    this.log = options.onLog ?? ((m) => console.log(`[discord-adapter] ${m}`));
  }

  isAuthorized(userId?: string, channelId?: string): boolean {
    if (this.allowedUserIds.size > 0 && (!userId || !this.allowedUserIds.has(userId))) {
      return false;
    }
    if (
      this.allowedChannelIds.size > 0 &&
      (!channelId || !this.allowedChannelIds.has(channelId))
    ) {
      return false;
    }
    return true;
  }

  async start(): Promise<void> {
    this.stopped = false;
    const gwRes = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: { Authorization: `Bot ${this.botToken}` },
    });
    if (!gwRes.ok) {
      throw new Error(`Failed to fetch Discord gateway URL: HTTP ${gwRes.status}`);
    }
    const gwData = (await gwRes.json()) as { url: string };
    const wsUrl = `${gwData.url}?v=10&encoding=json`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as GatewayPayload;
      void this.handleGatewayPayload(msg);
    });

    ws.addEventListener('close', (ev) => {
      this.clearHeartbeat();
      this.log(`Discord Gateway closed (${ev.code})`);
      if (!this.stopped) {
        setTimeout(() => {
          if (!this.stopped) void this.start().catch((e) => this.log(String(e)));
        }, 5000);
      }
    });

    ws.addEventListener('error', (err) => {
      this.log(`Discord Gateway error: ${String(err)}`);
    });
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    this.ws?.close();
    this.ws = null;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendGateway(op: number, d: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ op, d }));
    }
  }

  private async handleGatewayPayload(msg: GatewayPayload): Promise<void> {
    if (msg.s !== null) this.seq = msg.s;

    // Hello (op 10) -> start heartbeat + Identify (op 2)
    if (msg.op === 10) {
      const interval = (msg.d as { heartbeat_interval: number }).heartbeat_interval;
      this.clearHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        this.sendGateway(1, this.seq);
      }, interval);

      // Guilds (1) + GuildMessages (512) + DirectMessages (4096) + MessageContent (32768)
      const intents = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
      this.sendGateway(2, {
        token: this.botToken,
        intents,
        properties: {
          os: process.platform,
          browser: 'agy-control',
          device: 'agy-control',
        },
      });
      return;
    }

    if (msg.op === 1) {
      this.sendGateway(1, this.seq);
      return;
    }

    if (msg.t === 'READY') {
      const user = (msg.d as { user?: { username?: string } }).user;
      this.log(`Connected to Discord as ${user?.username ?? 'bot'}`);
      return;
    }

    if (msg.t === 'MESSAGE_CREATE') {
      const d = msg.d as {
        id: string;
        channel_id: string;
        content?: string;
        author?: { id: string; bot?: boolean };
      };
      if (d.author?.bot) return;
      const content = (d.content ?? '').trim();
      if (!content.toLowerCase().startsWith(this.prefix.toLowerCase())) return;
      if (!this.isAuthorized(d.author?.id, d.channel_id)) {
        await this.replyChannel(d.channel_id, {
          content: '권한이 없는 사용자 또는 채널입니다.',
        });
        return;
      }
      const cmdText = content.slice(this.prefix.length).trim() || 'help';
      const result = await this.executor.executeCommand(cmdText, 'discord');
      await this.replyChannel(d.channel_id, {
        embeds: [result.discordEmbed],
      });
      return;
    }

    if (msg.t === 'INTERACTION_CREATE') {
      const interaction = msg.d as {
        id: string;
        token: string;
        channel_id?: string;
        member?: { user?: { id: string } };
        user?: { id: string };
        data?: {
          name?: string;
          options?: Array<{ name: string; value?: string }>;
        };
      };
      const userId = interaction.member?.user?.id ?? interaction.user?.id;
      if (!this.isAuthorized(userId, interaction.channel_id)) {
        await this.replyInteraction(interaction.id, interaction.token, {
          content: '권한이 없는 사용자 또는 채널입니다.',
          flags: 64,
        });
        return;
      }

      const subCmd =
        interaction.data?.options?.find((o) => o.name === 'command')?.value ||
        interaction.data?.options?.[0]?.value ||
        'status';
      const result = await this.executor.executeCommand(subCmd, 'discord-slash');
      await this.replyInteraction(interaction.id, interaction.token, {
        embeds: [result.discordEmbed],
      });
    }
  }

  private async replyChannel(
    channelId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  }

  private async replyInteraction(
    interactionId: string,
    interactionToken: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await fetch(
      `https://discord.com/api/v10/interactions/${interactionId}/${interactionToken}/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 4, data }),
      },
    );
  }
}
