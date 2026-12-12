import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Recipe } from './recipe-schema.js';
import { envText } from './recipe.js';
import {
  AcpAuthRequiredError,
  AgyAcpClient,
  type AcpContentBlock,
  type AcpMcpServer,
} from './agy-acp-client.js';
import {
  McplDiscordBridge,
  type DiscordIncomingEvent,
} from './mcpl-discord-bridge.js';

export interface RunAgyAcpHostOptions {
  recipe: Recipe;
  dataDir: string;
  model: string;
  headless: boolean;
}

interface MountEntry {
  name: string;
  path: string;
  mode?: string;
}

type QueuedItem =
  | { kind: 'discord'; events: DiscordIncomingEvent[] }
  | { kind: 'heartbeat'; timestamp: string };

const DISCORD_SEND_TOOLS = new Set(['send_message', 'reply_message', 'send_dm', 'add_reaction']);

function resolveWorkspaceMounts(recipe: Recipe): MountEntry[] {
  const ws = recipe.modules?.workspace;
  if (!ws || typeof ws !== 'object' || !Array.isArray(ws.mounts)) return [];
  const out: MountEntry[] = [];
  for (const m of ws.mounts) {
    if (m && typeof m.name === 'string' && typeof m.path === 'string') {
      out.push({ name: m.name, path: resolve(m.path), mode: m.mode });
    }
  }
  return out;
}

function resolveMountedPath(relOrAbs: string, mounts: MountEntry[], fallbackRoot: string): string {
  if (isAbsolute(relOrAbs)) return relOrAbs;
  const slash = relOrAbs.indexOf('/');
  if (slash > 0) {
    const mountName = relOrAbs.slice(0, slash);
    const rest = relOrAbs.slice(slash + 1);
    const m = mounts.find((entry) => entry.name === mountName);
    if (m) return join(m.path, rest);
  }
  return resolve(fallbackRoot, relOrAbs);
}

function loadInstructionsText(recipe: Recipe, mounts: MountEntry[], cwd: string): string {
  const inst = recipe.modules?.instructions;
  if (!inst || typeof inst !== 'object' || !inst.path) return '';
  const full = resolveMountedPath(inst.path, mounts, cwd);
  if (!existsSync(full)) return '';
  const body = readFileSync(full, 'utf8').trim();
  if (!body) return '';
  const header = inst.header || '# Instructions';
  return `${header}\n\n${body}`;
}

function buildSystemPromptAppend(recipe: Recipe, mounts: MountEntry[], cwd: string): string {
  const parts: string[] = [];
  if (recipe.agent.systemPrompt?.trim()) {
    parts.push(recipe.agent.systemPrompt.trim());
  }
  const instructions = loadInstructionsText(recipe, mounts, cwd);
  if (instructions) {
    parts.push(instructions);
  }
  parts.push([
    '# Connectome Antigravity Runtime',
    `- You are running inside Connectome's Antigravity ACP harness on Excalibur. Your workspace is \`${cwd}\`.`,
    '- Messages from Discord DMs and channels arrive as user prompts tagged with `[Discord DM ...]` or `[Discord #channel ...]`.',
    '- **Replying on Discord:** When replying to an incoming Discord DM or channel message, you can simply write your reply as normal text — the host automatically delivers your response back to that DM or channel. If you instead call `send_message`, `reply_message`, or `send_dm` directly, the host will not double-post your final text. If a group-channel message is not for you and you choose not to chime in, respond with exactly `[SILENT]`.',
    '- **Heartbeats:** Periodic `[Heartbeat]` wakes are autonomous time. Plain text from a heartbeat is logged only and NOT automatically sent to Discord; call `send_dm` or `send_message` only if you genuinely have something worth sharing.',
    '- **Privacy boundary:** Never access `/home/vie/camelot` (Obsidian vault) or `.env` files.',
  ].join('\n'));
  return parts.join('\n\n---\n\n');
}

function formatDiscordTurnPrompt(events: DiscordIncomingEvent[], agentName: string): {
  blocks: AcpContentBlock[];
  primary: DiscordIncomingEvent;
} {
  const primary = events[events.length - 1]!;
  const tz = 'America/Los_Angeles';
  const nowStr = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date());

  const header = primary.isDM
    ? `[Discord DM from ${primary.authorName} (userId=${primary.authorId}) | ${nowStr} PT]`
    : `[Discord ${primary.guildName ? `${primary.guildName} ` : ''}#${primary.channelName || primary.discordChannelId} (channelId=${primary.discordChannelId}) | ${nowStr} PT]`;

  const lines: string[] = [header];
  for (const ev of events) {
    const flags: string[] = [];
    if (ev.isMention || ev.isExplicitMention) flags.push('mentions you');
    if (ev.isReplyToBot) flags.push('reply to you');
    const flagStr = flags.length ? ` (${flags.join(', ')})` : '';
    lines.push(`${ev.authorName}${flagStr}: ${ev.text}`);
  }
  if (!primary.isDM && !events.some((e) => e.isMention || e.isExplicitMention || e.isReplyToBot || new RegExp(`\\b${agentName}\\b`, 'i').test(e.text))) {
    lines.push('\n(Group channel message — reply naturally if you want to join in, or reply `[SILENT]` to stay quiet.)');
  }

  const blocks: AcpContentBlock[] = [{ type: 'text', text: lines.join('\n') }];
  for (const ev of events) {
    for (const img of ev.images) {
      blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
    }
  }
  return { blocks, primary };
}

function buildHeartbeatPrompt(agentName: string, tz: string): string {
  const nowStr = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date());
  return [
    `[Heartbeat — ${nowStr} (${tz})]`,
    `Autonomous wake for ${agentName}.`,
    'This is your own time on Excalibur. You can:',
    '- Check your workshop (`projects/`, `notes/`, `display/`), build or evolve a web piece at `workshop/projects/` (live on Tailnet at https://excalibur.tail8c5a95.ts.net:11443/), or paint/animate Excalibur\'s physical 1280×400 screen with your `display_*` tools.',
    '- Research something you are genuinely curious about via `web_search` / `web_fetch` / `x_search`.',
    '- Write notes to your own workspace memory if something shifted.',
    '- Only DM Vie (`send_dm`) or post in Discord if you actually have something concrete or fun to share; otherwise just finish quietly.',
  ].join('\n');
}

function isSilentReply(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^\[?SILENT\]?\.?$/i.test(t)) return true;
  return false;
}

export async function runAgyAcpHost(opts: RunAgyAcpHostOptions): Promise<void> {
  const { recipe, dataDir, model } = opts;
  const agentName = recipe.agent.name || recipe.name || 'Kino';
  const tz = recipe.agent.timezone || 'America/Los_Angeles';
  const log = (msg: string) => console.log(`[${new Date().toISOString()}] [acp-host:${agentName}] ${msg}`);

  mkdirSync(dataDir, { recursive: true });
  const pidFile = join(dataDir, 'headless.pid');
  writeFileSync(pidFile, String(process.pid));

  const mounts = resolveWorkspaceMounts(recipe);
  const rwMount = mounts.find((m) => m.mode !== 'read-only') ?? mounts[0];
  const cwd = rwMount?.path ?? process.cwd();
  const additionalDirs = mounts
    .map((m) => m.path)
    .filter((p) => p !== cwd);

  const systemPromptAppend = buildSystemPromptAppend(recipe, mounts, cwd);

  let stopping = false;
  let discordBridge: McplDiscordBridge | null = null;
  let acpClient: AgyAcpClient | null = null;
  let currentTurnSentDiscord = false;

  const queue: QueuedItem[] = [];
  let processing = false;
  let wakeLoopResolve: (() => void) | null = null;

  function enqueueDiscord(ev: DiscordIncomingEvent): void {
    if (ev.isBot) return;
    log(`Incoming Discord ${ev.isDM ? 'DM' : `#${ev.channelName || ev.discordChannelId}`} from ${ev.authorName}: ${ev.text.slice(0, 120).replace(/\n/g, ' ')}`);
    const last = queue[queue.length - 1];
    if (last && last.kind === 'discord' && last.events[0]?.channelMcplId === ev.channelMcplId) {
      last.events.push(ev);
    } else {
      queue.push({ kind: 'discord', events: [ev] });
    }
    wakeLoopResolve?.();
  }

  function enqueueHeartbeat(): void {
    if (queue.some((q) => q.kind === 'heartbeat')) return;
    queue.push({ kind: 'heartbeat', timestamp: new Date().toISOString() });
    wakeLoopResolve?.();
  }

  // 1. Start Discord MCPL bridge (if configured in recipe.mcpServers.discord)
  const mcpConfigs = recipe.mcpServers ?? {};
  const discordCfg = mcpConfigs.discord;
  if (discordCfg && 'command' in discordCfg && discordCfg.command) {
    discordBridge = new McplDiscordBridge({
      command: discordCfg.command,
      args: Array.isArray(discordCfg.args) ? discordCfg.args.map(String) : [],
      env: discordCfg.env ? envText(discordCfg.env) : {},
      onIncoming: enqueueDiscord,
      onToolCall: (toolName) => {
        if (DISCORD_SEND_TOOLS.has(toolName)) {
          currentTurnSentDiscord = true;
        }
      },
      log: (m) => console.log(`[${new Date().toISOString()}] [discord-bridge] ${m}`),
    });
    await discordBridge.start();
  }

  // 2. Build ACP mcpServers list (local Discord HTTP proxy + all other stdio MCP servers from recipe)
  const acpMcpServers: AcpMcpServer[] = [];
  if (discordBridge?.mcpUrl) {
    acpMcpServers.push({
      type: 'http',
      name: 'discord',
      url: discordBridge.mcpUrl,
      headers: [],
    });
  }
  for (const [name, cfg] of Object.entries(mcpConfigs)) {
    if (name === 'discord') continue;
    if (!cfg || typeof cfg !== 'object') continue;
    if ('command' in cfg && typeof cfg.command === 'string') {
      const envEntries = cfg.env
        ? Object.entries(envText(cfg.env)).map(([k, v]) => ({ name: k, value: v }))
        : [];
      acpMcpServers.push({
        name,
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env: envEntries,
      });
    } else if ('url' in cfg && typeof (cfg as any).url === 'string') {
      acpMcpServers.push({
        type: 'http',
        name,
        url: String((cfg as any).url),
        headers: [],
      });
    }
  }

  // 3. Create AgyAcpClient
  const acpCfg = recipe.agent.acp;
  const useApiKey = Boolean(acpCfg?.useApiKey || process.env.AGY_USE_API_KEY === '1');
  const sessionFile = join(dataDir, 'acp-session.json');
  acpClient = new AgyAcpClient({
    binary: acpCfg?.binary,
    args: acpCfg?.args,
    cwd,
    additionalDirs,
    sessionFile,
    mcpServers: acpMcpServers,
    systemPromptAppend,
    model,
    thoughtLevel: acpCfg?.thoughtLevel,
    mode: acpCfg?.mode,
    skipPermissions: acpCfg?.skipPermissions ?? true,
    useApiKey,
    apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || undefined,
    log: (m) => console.log(`[${new Date().toISOString()}] [agy-acp] ${m}`),
  });

  // Connect (if not yet authenticated, stay alive cleanly and retry every 30s until user runs `agy acp --login`)
  let connected = false;
  while (!connected && !stopping) {
    try {
      const { sessionId, isNew } = await acpClient.connect();
      connected = true;
      log(`Connected to Antigravity ACP (session=${sessionId}, isNew=${isNew}, model=${model}, mcpServers=${acpMcpServers.map((s) => s.name).join(',')})`);

      // Seed continuity memory from Connectome Chronicle on first fresh session
      const rec = acpClient.readSessionRecord();
      const seedCandidate = acpCfg?.seedMemoryPath
        ? resolveMountedPath(acpCfg.seedMemoryPath, mounts, cwd)
        : join(cwd, 'memory', 'chronicle-seed.md');
      if (isNew && !rec?.seeded && existsSync(seedCandidate)) {
        const seedText = readFileSync(seedCandidate, 'utf8').trim();
        if (seedText) {
          log(`Seeding fresh ACP session with Chronicle memory (${seedText.length} chars from ${seedCandidate})`);
          await acpClient.prompt([{
            type: 'text',
            text: [
              '[Connectome Continuity Seed — Internal Boot Turn]',
              'You just transitioned onto the Antigravity ACP harness on Excalibur. Below is your consolidated memory and continuity from your Connectome Chronicle before the switch. Absorb it as your own lived history, check that your tools (`web`, `discord`, `display_*`) feel at hand, and reply briefly with `[SILENT]` (this turn is not sent to Discord).',
              '',
              seedText,
            ].join('\n'),
          }]);
          acpClient.writeSessionRecord({ sessionId, model, seeded: true });
          log('Chronicle continuity seed absorbed.');
        }
      }
    } catch (err: any) {
      try { await acpClient.close(); } catch {}
      if (err instanceof AcpAuthRequiredError) {
        log('WAITING FOR ANTIGRAVITY AUTH: ' + err.message);
        await new Promise((r) => setTimeout(r, 30_000));
      } else {
        log(`ACP connect error: ${err?.message || err} — retrying in 15s`);
        await new Promise((r) => setTimeout(r, 15_000));
      }
    }
  }

  // 4. Heartbeat timer
  const heartbeatEnabled = Boolean(recipe.modules?.heartbeat) && (acpCfg?.heartbeatMinutes ?? 240) > 0;
  const heartbeatIntervalMs = (acpCfg?.heartbeatMinutes ?? 240) * 60_000;
  const heartbeatFile = join(dataDir, 'acp-heartbeat.json');
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  if (heartbeatEnabled && !stopping) {
    let lastTickMs = Date.now();
    try {
      if (existsSync(heartbeatFile)) {
        const parsed = JSON.parse(readFileSync(heartbeatFile, 'utf8'));
        if (typeof parsed.lastTickMs === 'number') lastTickMs = parsed.lastTickMs;
      } else {
        writeFileSync(heartbeatFile, JSON.stringify({ lastTickMs, intervalMs: heartbeatIntervalMs }, null, 2));
      }
    } catch {}
    log(`Heartbeat active every ${Math.round(heartbeatIntervalMs / 60_000)}m`);
    heartbeatTimer = setInterval(() => {
      if (stopping) return;
      const now = Date.now();
      if (now - lastTickMs >= heartbeatIntervalMs) {
        lastTickMs = now;
        try {
          writeFileSync(heartbeatFile, JSON.stringify({ lastTickMs, intervalMs: heartbeatIntervalMs }, null, 2));
        } catch {}
        enqueueHeartbeat();
      }
    }, 30_000);
    heartbeatTimer.unref();
  }

  // 5. Signal handling for clean shutdown
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log(`Received ${sig}, shutting down cleanly...`);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    wakeLoopResolve?.();
    try { await acpClient?.close(); } catch {}
    try { await discordBridge?.close(); } catch {}
    try { if (existsSync(pidFile)) unlinkSync(pidFile); } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  // 6. Main serialized turn loop
  log(`${agentName} is live on Antigravity ACP harness. Waiting for Discord events & heartbeats.`);
  while (!stopping) {
    if (!queue.length) {
      await new Promise<void>((r) => { wakeLoopResolve = r; });
      wakeLoopResolve = null;
      continue;
    }
    if (processing) continue;
    const item = queue.shift()!;
    processing = true;
    currentTurnSentDiscord = false;

    try {
      if (item.kind === 'discord') {
        const { blocks, primary } = formatDiscordTurnPrompt(item.events, agentName);
        let typingTimer: ReturnType<typeof setInterval> | null = null;
        if (discordBridge) {
          discordBridge.sendTyping(primary.channelMcplId);
          typingTimer = setInterval(() => {
            discordBridge?.sendTyping(primary.channelMcplId);
          }, 7_000);
        }
        try {
          const { text, stopReason } = await acpClient!.prompt(blocks);
          log(`Discord turn finished (stopReason=${stopReason}, chars=${text.length}, sentDirectly=${currentTurnSentDiscord})`);
          if (!currentTurnSentDiscord && !isSilentReply(text) && discordBridge) {
            await discordBridge.sendReply(primary, text);
            log(`Routed ${text.length} chars back to ${primary.isDM ? `DM ${primary.authorName}` : `#${primary.channelName || primary.discordChannelId}`}`);
          }
        } finally {
          if (typingTimer) clearInterval(typingTimer);
        }
      } else if (item.kind === 'heartbeat') {
        log('Running autonomous heartbeat turn...');
        const { text, stopReason } = await acpClient!.prompt([
          { type: 'text', text: buildHeartbeatPrompt(agentName, tz) },
        ]);
        log(`Heartbeat turn finished (stopReason=${stopReason}, chars=${text.length}, sentDiscord=${currentTurnSentDiscord})`);
      }
    } catch (err: any) {
      log(`Turn error: ${err?.message || err}`);
      if (item.kind === 'discord' && discordBridge && item.events[0]?.isDM) {
        if (err instanceof AcpAuthRequiredError || String(err?.message || '').toLowerCase().includes('authentication required')) {
          try {
            await discordBridge.sendReply(
              item.events[item.events.length - 1]!,
              'Antigravity ACP needs sign-in on Excalibur (`~/.local/bin/agy acp --login`).',
            );
          } catch {}
        }
      }
      // If the ACP process died, try reconnecting cleanly before the next turn
      if (!acpClient?.currentSessionId && !stopping) {
        try {
          await acpClient?.connect();
        } catch (reErr: any) {
          log(`Reconnect failed: ${reErr?.message || reErr}`);
        }
      }
    } finally {
      processing = false;
    }
  }
}
