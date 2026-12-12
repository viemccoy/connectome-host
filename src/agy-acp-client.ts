import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpHttpMcpServer {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer;

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface AcpSessionRecord {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  seeded?: boolean;
}

export interface AgyAcpClientOptions {
  binary?: string;
  args?: string[];
  cwd: string;
  additionalDirs?: string[];
  sessionFile: string;
  mcpServers: AcpMcpServer[];
  systemPromptAppend?: string;
  model?: string;
  thoughtLevel?: string;
  mode?: string;
  skipPermissions?: boolean;
  useApiKey?: boolean;
  apiKey?: string;
  log?: (msg: string) => void;
}

export class AcpAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpAuthRequiredError';
  }
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  method: string;
  timer?: ReturnType<typeof setTimeout>;
}

function resolveAgyBinary(preferred?: string): string {
  if (preferred && preferred.trim()) return preferred.trim();
  if (process.env.AGY_BIN && process.env.AGY_BIN.trim()) return process.env.AGY_BIN.trim();
  const localBin = join(homedir(), '.local', 'bin', 'agy');
  if (existsSync(localBin)) return localBin;
  return 'agy';
}

function matchModelId(requested: string | undefined, available: Array<{ modelId?: string; id?: string; value?: string }>): string | null {
  if (!requested || !available.length) return null;
  const ids = available
    .map((m) => m.modelId || m.id || m.value || '')
    .filter(Boolean);
  const req = requested.trim().toLowerCase();
  const exact = ids.find((id) => id.toLowerCase() === req);
  if (exact) return exact;
  // Prefix match: e.g. "gemini-4-neon" -> prefer "-high", then "-medium", then first match
  const prefixed = ids.filter((id) => id.toLowerCase().startsWith(req + '-') || id.toLowerCase().startsWith(req));
  if (prefixed.length) {
    return prefixed.find((id) => id.toLowerCase().endsWith('-high'))
      ?? prefixed.find((id) => id.toLowerCase().endsWith('-medium'))
      ?? prefixed[0]!;
  }
  return null;
}

export class AgyAcpClient {
  private readonly opts: AgyAcpClientOptions;
  private readonly log: (msg: string) => void;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private sessionId: string | null = null;
  private isNewSession = false;
  private activeChunks: string[] = [];
  private activeOnDelta: ((delta: string) => void) | null = null;
  private closed = false;

  constructor(opts: AgyAcpClientOptions) {
    this.opts = opts;
    this.log = opts.log ?? ((m) => console.log(`[agy-acp] ${m}`));
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  get startedFreshSession(): boolean {
    return this.isNewSession;
  }

  readSessionRecord(): AcpSessionRecord | null {
    try {
      if (existsSync(this.opts.sessionFile)) {
        return JSON.parse(readFileSync(this.opts.sessionFile, 'utf8')) as AcpSessionRecord;
      }
    } catch {}
    return null;
  }

  writeSessionRecord(patch: Partial<AcpSessionRecord> & { sessionId: string }): AcpSessionRecord {
    const prev = this.readSessionRecord();
    const now = new Date().toISOString();
    const rec: AcpSessionRecord = {
      sessionId: patch.sessionId,
      createdAt: prev?.sessionId === patch.sessionId ? prev.createdAt : now,
      updatedAt: now,
      model: patch.model ?? prev?.model,
      seeded: patch.seeded ?? (prev?.sessionId === patch.sessionId ? prev.seeded : false),
    };
    mkdirSync(dirname(this.opts.sessionFile), { recursive: true });
    writeFileSync(this.opts.sessionFile, JSON.stringify(rec, null, 2));
    return rec;
  }

  async connect(): Promise<{ sessionId: string; isNew: boolean }> {
    this.closed = false;
    await this.spawnProcess();

    const init = await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'connectome-host', version: '1.0.0' },
    }, 30_000);
    const info = init?.agentInfo;
    this.log(`Initialized ${info?.name ?? 'ACP'} v${info?.version ?? '?'}`);

    if (this.opts.useApiKey && this.opts.apiKey) {
      await this.rpc('authenticate', { methodId: 'gemini-api-key' }, 20_000);
      this.log('Authenticated via gemini-api-key');
    }

    const meta = this.opts.systemPromptAppend
      ? { antigravity: { systemPrompt: { append: this.opts.systemPromptAppend } } }
      : undefined;

    const saved = this.readSessionRecord();
    let sessionResp: any = null;
    let isNew = true;

    if (saved?.sessionId) {
      for (const method of ['session/resume', 'session/load'] as const) {
        try {
          this.log(`Attempting ${method} for saved session ${saved.sessionId}`);
          const resp = await this.rpc(method, {
            sessionId: saved.sessionId,
            cwd: this.opts.cwd,
            mcpServers: this.opts.mcpServers,
            ...(meta ? { _meta: meta } : {}),
          }, 45_000);
          this.sessionId = resp?.sessionId || saved.sessionId;
          sessionResp = resp;
          isNew = false;
          this.log(`Resumed existing ACP session ${this.sessionId} via ${method}`);
          break;
        } catch (err: any) {
          if (this.isAuthError(err)) {
            throw new AcpAuthRequiredError(
              `Antigravity CLI is not authenticated. SSH into this host and run:\n  ${resolveAgyBinary(this.opts.binary)} acp --login`
            );
          }
          this.log(`${method} did not resume (${err?.message || err}); falling back`);
        }
      }
    }

    if (!this.sessionId) {
      try {
        sessionResp = await this.rpc('session/new', {
          cwd: this.opts.cwd,
          mcpServers: this.opts.mcpServers,
          ...(meta ? { _meta: meta } : {}),
        }, 60_000);
      } catch (err: any) {
        if (this.isAuthError(err)) {
          throw new AcpAuthRequiredError(
            `Antigravity CLI is not authenticated. SSH into this host and run:\n  ${resolveAgyBinary(this.opts.binary)} acp --login`
          );
        }
        throw err;
      }
      this.sessionId = sessionResp?.sessionId;
      if (!this.sessionId) {
        throw new Error(`session/new returned no sessionId: ${JSON.stringify(sessionResp).slice(0, 300)}`);
      }
      isNew = true;
      this.log(`Created new ACP session ${this.sessionId}`);
    }

    this.isNewSession = isNew;
    await this.applySessionOptions(sessionResp);
    this.writeSessionRecord({
      sessionId: this.sessionId,
      model: this.opts.model,
    });

    return { sessionId: this.sessionId, isNew };
  }

  private async applySessionOptions(sessionResp: any): Promise<void> {
    if (!this.sessionId) return;
    const availableModels: Array<{ modelId?: string; id?: string; value?: string }> =
      sessionResp?.models?.availableModels
      ?? (Array.isArray(sessionResp?.configOptions)
        ? (sessionResp.configOptions.find((o: any) => o.id === 'model')?.options ?? [])
        : []);

    const matched = matchModelId(this.opts.model, availableModels) || this.opts.model;
    if (matched) {
      try {
        await this.rpc('session/set_config_option', {
          sessionId: this.sessionId,
          configId: 'model',
          value: matched,
        }, 15_000);
        this.log(`Selected model via config option: ${matched}`);
      } catch {
        try {
          await this.rpc('session/set_model', {
            sessionId: this.sessionId,
            modelId: matched,
          }, 15_000);
          this.log(`Selected model via session/set_model: ${matched}`);
        } catch (err: any) {
          this.log(`Could not explicitly set model "${matched}" (${err?.message || err}); using server default`);
        }
      }
    }

    if (this.opts.thoughtLevel) {
      try {
        await this.rpc('session/set_config_option', {
          sessionId: this.sessionId,
          configId: 'thought_level',
          value: this.opts.thoughtLevel,
        }, 15_000);
        this.log(`Set thought_level: ${this.opts.thoughtLevel}`);
      } catch (err: any) {
        this.log(`Could not set thought_level "${this.opts.thoughtLevel}": ${err?.message || err}`);
      }
    }

    if (this.opts.mode) {
      try {
        await this.rpc('session/set_mode', {
          sessionId: this.sessionId,
          modeId: this.opts.mode,
        }, 15_000);
        this.log(`Set mode: ${this.opts.mode}`);
      } catch (err: any) {
        this.log(`Could not set mode "${this.opts.mode}": ${err?.message || err}`);
      }
    }
  }

  async prompt(
    blocks: AcpContentBlock[],
    opts?: { onTextDelta?: (delta: string) => void; timeoutMs?: number },
  ): Promise<{ text: string; stopReason: string }> {
    if (!this.proc || !this.sessionId) {
      await this.connect();
    }
    this.activeChunks = [];
    this.activeOnDelta = opts?.onTextDelta ?? null;
    try {
      const result = await this.rpc('session/prompt', {
        sessionId: this.sessionId,
        prompt: blocks,
      }, opts?.timeoutMs ?? 10 * 60_000);
      const text = this.activeChunks.join('').trim();
      return { text, stopReason: String(result?.stopReason ?? 'end_turn') };
    } finally {
      this.activeOnDelta = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.sessionId = null;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error('ACP client closed'));
    }
    this.pending.clear();
    if (proc && !proc.killed) {
      try { proc.kill('SIGTERM'); } catch {}
    }
  }

  private isAuthError(err: any): boolean {
    const code = err?.code;
    const msg = String(err?.message || '').toLowerCase();
    return code === -32000 || msg.includes('authentication required') || msg.includes('not authenticated') || msg.includes('sign in');
  }

  private async spawnProcess(): Promise<void> {
    if (this.proc && !this.proc.killed) return;
    const bin = resolveAgyBinary(this.opts.binary);
    const args = ['acp', '--stdio'];
    if (this.opts.skipPermissions !== false) {
      args.push('--dangerously-skip-permissions');
    }
    for (const dir of this.opts.additionalDirs ?? []) {
      if (dir && dir !== this.opts.cwd) {
        args.push('--add-dir', dir);
      }
    }
    if (this.opts.args?.length) {
      args.push(...this.opts.args);
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      // Strip raw Gemini API keys by default so agy acp uses the Antigravity OAuth subscription
      if (!this.opts.useApiKey && (k === 'GEMINI_API_KEY' || k === 'GOOGLE_API_KEY')) continue;
      env[k] = v;
    }
    if (this.opts.useApiKey && this.opts.apiKey) {
      env.GEMINI_API_KEY = this.opts.apiKey;
    }

    this.log(`Spawning ${bin} ${args.join(' ')} (cwd=${this.opts.cwd})`);
    const proc = spawn(bin, args, {
      cwd: this.opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;

    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8').trim();
      if (s) this.log(`[stderr] ${s}`);
    });

    proc.on('exit', (code, sig) => {
      this.log(`Process exited (code=${code}, signal=${sig})`);
      if (this.proc === proc) {
        this.proc = null;
        this.sessionId = null;
      }
      const err = new Error(`agy acp exited unexpectedly (code=${code}, signal=${sig})`);
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => this.handleLine(line));
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.log(`[non-json stdout] ${trimmed.slice(0, 200)}`);
      return;
    }

    // Response to one of our outgoing requests
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const err: any = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // Incoming request from server (needs a JSON-RPC response)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id, msg.method, msg.params);
      return;
    }

    // Incoming notification from server
    if (typeof msg.method === 'string') {
      this.handleNotification(msg.method, msg.params);
    }
  }

  private handleServerRequest(id: number | string, method: string, params: any): void {
    if (method === 'session/request_permission') {
      const options: Array<{ optionId: string; kind?: string; name?: string }> = params?.options ?? [];
      const chosen =
        options.find((o) => o.kind === 'allow_always')
        ?? options.find((o) => o.kind === 'allow_once')
        ?? options[0];
      if (chosen) {
        this.log(`Auto-approving permission "${params?.toolCall?.title || 'tool'}" -> ${chosen.optionId}`);
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'selected', optionId: chosen.optionId } },
        });
      } else {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'cancelled' } },
        });
      }
      return;
    }

    this.log(`Unhandled ACP server request: ${method}`);
    this.sendRaw({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not implemented by connectome-host: ${method}` },
    });
  }

  private handleNotification(method: string, params: any): void {
    if (method !== 'session/update') return;
    const upd = params?.update;
    if (!upd || typeof upd !== 'object') return;
    const kind = upd.sessionUpdate;

    if (kind === 'agent_message_chunk') {
      const text = upd.content?.type === 'text' ? String(upd.content.text ?? '') : '';
      if (text) {
        this.activeChunks.push(text);
        try { this.activeOnDelta?.(text); } catch {}
      }
    } else if (kind === 'tool_call') {
      const title = upd.title || upd.toolCallId || 'tool';
      this.log(`tool_call: ${title}`);
    } else if (kind === 'tool_call_update' && upd.status === 'failed') {
      this.log(`tool_call_failed: ${upd.title || upd.toolCallId}`);
    }
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  private rpc(method: string, params: unknown, timeoutMs = 60_000): Promise<any> {
    if (!this.proc || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`ACP process is not running (calling ${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP RPC timeout after ${timeoutMs}ms on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }
}
