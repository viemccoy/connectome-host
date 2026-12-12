import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface DiscordIncomingEvent {
  channelMcplId: string;
  discordChannelId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  channelName?: string;
  guildName?: string;
  isDM: boolean;
  isMention: boolean;
  isExplicitMention: boolean;
  isReplyToBot: boolean;
  isBot: boolean;
  text: string;
  rawContent?: string;
  images: Array<{ data: string; mimeType: string }>;
  timestamp: string;
}

export interface McplDiscordBridgeOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  onIncoming: (event: DiscordIncomingEvent) => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
  log?: (msg: string) => void;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function extractSnowflake(channelId: string): string {
  const s = String(channelId || '').trim();
  if (/^\d{15,22}$/.test(s)) return s;
  const parts = s.split(':');
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d{15,22}$/.test(parts[i]!)) return parts[i]!;
  }
  return s;
}

function splitDiscordMessage(text: string, maxLen = 1950): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.2) cut = maxLen;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class McplDiscordBridge {
  private readonly opts: McplDiscordBridgeOptions;
  private readonly log: (msg: string) => void;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private tools: any[] = [];
  private httpServer: ReturnType<typeof Bun.serve> | null = null;
  private _mcpUrl = '';
  private closed = false;

  constructor(opts: McplDiscordBridgeOptions) {
    this.opts = opts;
    this.log = opts.log ?? ((m) => console.log(`[discord-bridge] ${m}`));
  }

  get mcpUrl(): string {
    return this._mcpUrl;
  }

  async start(): Promise<void> {
    this.closed = false;
    await this.spawnDiscordMcpl();
    await this.startHttpProxy();
  }

  private async spawnDiscordMcpl(): Promise<void> {
    this.log(`Spawning ${this.opts.command} ${this.opts.args.join(' ')}`);
    const proc = spawn(this.opts.command, this.opts.args, {
      env: { ...process.env, ...this.opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;

    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8').trim();
      if (s) this.log(`[stderr] ${s}`);
    });

    proc.on('exit', (code, sig) => {
      this.log(`discord-mcpl exited (code=${code}, signal=${sig})`);
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error(`discord-mcpl exited (code=${code}, sig=${sig})`));
      }
      this.pending.clear();
      if (!this.closed) {
        this.log('Restarting discord-mcpl in 5s...');
        setTimeout(() => {
          if (!this.closed) {
            this.spawnDiscordMcpl().catch((e) => this.log(`Restart failed: ${e?.message || e}`));
          }
        }, 5_000);
      }
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => this.handleLine(line));

    const init = await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {
        experimental: {
          mcpl: {
            version: '0.4',
            pushEvents: true,
            channels: true,
          },
        },
      },
      clientInfo: { name: 'connectome-agy-acp', version: '1.0.0' },
    }, 30_000);
    this.log(`Connected to ${init?.serverInfo?.name ?? 'discord-mcpl'} v${init?.serverInfo?.version ?? '?'}`);
    this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    // Send initial featureSets/update policy so discord-mcpl becomes ready immediately without 20s grace wait
    const advertisedSets: string[] = (init?.capabilities?.experimental?.mcpl?.featureSets ?? [])
      .map((f: any) => (typeof f === 'string' ? f : f?.name))
      .filter(Boolean);
    if (advertisedSets.length) {
      try {
        await this.rpc('featureSets/update', { enabled: advertisedSets }, 10_000);
        this.log(`Enabled MCPL feature sets: ${advertisedSets.join(', ')}`);
      } catch (err: any) {
        this.log(`featureSets/update note: ${err?.message || err}`);
      }
    }

    const listed = await this.rpc('tools/list', {}, 20_000);
    this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
    this.log(`Loaded ${this.tools.length} Discord MCP tools`);
  }

  private async startHttpProxy(): Promise<void> {
    if (this.httpServer) return;
    const bridge = this;
    this.httpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== '/mcp') {
          return new Response('Not Found', { status: 404 });
        }
        if (req.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (req.method === 'GET') {
          return new Response('Method Not Allowed', { status: 405 });
        }
        if (req.method !== 'POST') {
          return new Response('Method Not Allowed', { status: 405 });
        }

        let body: any;
        try {
          body = await req.json();
        } catch {
          return Response.json(
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
            { status: 400 },
          );
        }

        // Handle JSON-RPC notifications (no id)
        if (body.id === undefined || body.id === null) {
          return new Response(null, { status: 202 });
        }

        const id = body.id;
        const method = String(body.method || '');
        const params = body.params ?? {};

        try {
          if (method === 'initialize') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: params?.protocolVersion || '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'discord', version: '1.0.0' },
              },
            });
          }
          if (method === 'ping') {
            return Response.json({ jsonrpc: '2.0', id, result: {} });
          }
          if (method === 'tools/list') {
            if (!bridge.tools.length) {
              const listed = await bridge.rpc('tools/list', {}, 15_000);
              bridge.tools = Array.isArray(listed?.tools) ? listed.tools : [];
            }
            return Response.json({ jsonrpc: '2.0', id, result: { tools: bridge.tools } });
          }
          if (method === 'tools/call') {
            const toolName = String(params?.name || '');
            const toolArgs = (params?.arguments && typeof params.arguments === 'object') ? params.arguments : {};
            try { bridge.opts.onToolCall?.(toolName, toolArgs); } catch {}
            const result = await bridge.callTool(toolName, toolArgs);
            return Response.json({ jsonrpc: '2.0', id, result });
          }
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        } catch (err: any) {
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: err?.message || String(err) },
          });
        }
      },
    });
    this._mcpUrl = `http://127.0.0.1:${this.httpServer.port}/mcp`;
    this.log(`Local Discord MCP HTTP proxy listening on ${this._mcpUrl}`);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    return this.rpc('tools/call', { name, arguments: args }, 30_000);
  }

  sendTyping(channelMcplId: string): void {
    try {
      this.sendRaw({
        jsonrpc: '2.0',
        method: 'channels/typing',
        params: { channelId: channelMcplId },
      });
    } catch {}
  }

  async sendReply(event: DiscordIncomingEvent, text: string): Promise<void> {
    const chunks = splitDiscordMessage(text);
    for (let i = 0; i < chunks.length; i++) {
      const content = chunks[i]!;
      if (event.isDM) {
        await this.callTool('send_dm', { userId: event.authorId, content });
      } else if (i === 0 && event.messageId) {
        try {
          await this.callTool('reply_message', {
            channelId: event.discordChannelId,
            messageId: event.messageId,
            content,
          });
        } catch {
          await this.callTool('send_message', {
            channelId: event.discordChannelId,
            content,
          });
        }
      } else {
        await this.callTool('send_message', {
          channelId: event.discordChannelId,
          content,
        });
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    try { this.httpServer?.stop(true); } catch {}
    this.httpServer = null;
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill('SIGTERM'); } catch {}
    }
    this.proc = null;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        p.reject(new Error(msg.error.message || `discord-mcpl error ${msg.error.code}`));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }
  }

  private handleServerRequest(id: number | string, method: string, params: any): void {
    if (method === 'channels/register') {
      this.sendRaw({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'push/event') {
      this.sendRaw({ jsonrpc: '2.0', id, result: { accepted: true } });
      const ev = this.parseIncomingFromPush(params);
      if (ev) this.opts.onIncoming(ev);
      return;
    }

    if (method === 'channels/incoming') {
      const messages = Array.isArray(params?.messages) ? params.messages : [params];
      const results = messages.map((m: any) => ({ messageId: m?.messageId, accepted: true }));
      this.sendRaw({ jsonrpc: '2.0', id, result: { results } });
      for (const m of messages) {
        const ev = this.parseIncomingFromChannel(m);
        if (ev) this.opts.onIncoming(ev);
      }
      return;
    }

    // Acknowledge other MCPL host callbacks harmlessly
    this.sendRaw({ jsonrpc: '2.0', id, result: {} });
  }

  private parseIncomingFromPush(params: any): DiscordIncomingEvent | null {
    const meta = params?.origin ?? params?.metadata ?? {};
    const contentBlocks: any[] = Array.isArray(params?.payload?.content) ? params.payload.content : [];
    const textParts: string[] = [];
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const block of contentBlocks) {
      if (block?.type === 'text' && block.text) textParts.push(String(block.text));
      else if (block?.type === 'image' && block.data && block.mimeType) {
        images.push({ data: String(block.data), mimeType: String(block.mimeType) });
      }
    }
    const text = textParts.join('\n').trim();
    if (!text && !images.length) return null;
    if (!meta.authorId && !meta.authorName) {
      this.log(`Skipping non-author push/event (featureSet=${params?.featureSet ?? '?'}, eventId=${params?.eventId ?? '?'})`);
      return null;
    }

    const channelMcplId = String(meta.mcplChannelId || params?.channel || meta.channelId || '');
    const discordChannelId = extractSnowflake(String(meta.channelId || channelMcplId));
    return {
      channelMcplId,
      discordChannelId,
      messageId: String(meta.messageId || params?.eventId?.replace(/^discord_msg_/, '') || ''),
      authorId: String(meta.authorId || ''),
      authorName: String(meta.authorName || 'unknown'),
      channelName: meta.channelName ? String(meta.channelName) : undefined,
      guildName: meta.guildName ? String(meta.guildName) : undefined,
      isDM: Boolean(meta.isDM) || channelMcplId.includes(':dm:'),
      isMention: Boolean(meta.isMention),
      isExplicitMention: Boolean(meta.isExplicitMention),
      isReplyToBot: Boolean(meta.isReplyToBot),
      isBot: Boolean(meta.isBot),
      text,
      rawContent: meta.rawContent ? String(meta.rawContent) : undefined,
      images,
      timestamp: String(params?.timestamp || new Date().toISOString()),
    };
  }

  private parseIncomingFromChannel(m: any): DiscordIncomingEvent | null {
    const meta = m?.metadata ?? {};
    const contentBlocks: any[] = Array.isArray(m?.content) ? m.content : [];
    const textParts: string[] = [];
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const block of contentBlocks) {
      if (block?.type === 'text' && block.text) textParts.push(String(block.text));
      else if (block?.type === 'image' && block.data && block.mimeType) {
        images.push({ data: String(block.data), mimeType: String(block.mimeType) });
      }
    }
    const text = textParts.join('\n').trim();
    if (!text && !images.length) return null;
    const channelMcplId = String(m?.channelId || '');
    return {
      channelMcplId,
      discordChannelId: extractSnowflake(channelMcplId),
      messageId: String(m?.messageId || ''),
      authorId: String(m?.author?.id || meta.authorId || ''),
      authorName: String(m?.author?.name || meta.authorName || 'unknown'),
      channelName: meta.channelName ? String(meta.channelName) : undefined,
      guildName: meta.guildName ? String(meta.guildName) : undefined,
      isDM: Boolean(meta.isDM) || channelMcplId.includes(':dm:'),
      isMention: Boolean(meta.isMention),
      isExplicitMention: Boolean(meta.isExplicitMention),
      isReplyToBot: Boolean(meta.isReplyToBot),
      isBot: Boolean(meta.isBot),
      text,
      rawContent: meta.rawContent ? String(meta.rawContent) : undefined,
      images,
      timestamp: String(m?.timestamp || new Date().toISOString()),
    };
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  private rpc(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    if (!this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`discord-mcpl is not running (${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`discord-mcpl RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }
}
