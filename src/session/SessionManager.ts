import EventEmitter from 'eventemitter3';
import Database from 'better-sqlite3';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { ChatMessage, ChatSession, ModelInfo, ThinkingLevel } from '../llm/types';
import { ContextWindow } from './ContextWindow';
import { ANTHROPIC_MODELS } from '../llm/providers/AnthropicProvider';
import { SESSIONS_DATA_DIR, ensureDir } from '../utils/constants';
import { estimateTokens } from '../utils/tokens';
import { coerceThinkingLevelForModel, normalizeThinkingLevel } from '../utils/thinking';

interface SessionRecord {
  id: string;
  title: string;
  model_id: string;
  provider: string;
  thinking_level: string;
  system_prompt: string;
  token_budget: number;
  used_tokens: number;
  project_root: string | null;
  created_at: number;
  updated_at: number;
}

interface MessageRecord {
  id: string;
  session_id: string;
  role: string;
  content_json: string;
  raw_text: string;
  token_count: number | null;
  model_id: string | null;
  thinking_level: string | null;
  duration_ms: number | null;
  timestamp: number;
}

interface SessionEntry {
  session: ChatSession;
  window: ContextWindow;
}

type SessionEvents = {
  session_created: (session: ChatSession) => void;
  session_deleted: (sessionId: string) => void;
  model_switched: (sessionId: string, newModel: ModelInfo, messagesPreserved: number) => void;
  thinking_level_changed: (sessionId: string, level: ThinkingLevel) => void;
  message_added: (sessionId: string, message: ChatMessage) => void;
};

const DEFAULT_MODEL: ModelInfo = ANTHROPIC_MODELS[0] // Claude Opus 4.6 — used for session bootstrapping only

export class SessionManager extends EventEmitter<SessionEvents> {
  private sessions = new Map<string, SessionEntry>();
  private activeSessionId: string | null = null;
  private db: Database.Database;

  constructor(dataDir: string = SESSIONS_DATA_DIR) {
    super();
    ensureDir(dataDir);
    const dbPath = path.join(dataDir, 'sessions.db');
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initDB();
  }

  private initDB(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        model_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        thinking_level TEXT NOT NULL DEFAULT 'none',
        system_prompt TEXT NOT NULL DEFAULT '',
        token_budget INTEGER NOT NULL DEFAULT 0,
        used_tokens INTEGER NOT NULL DEFAULT 0,
        project_root TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content_json TEXT NOT NULL,
        raw_text TEXT NOT NULL DEFAULT '',
        token_count INTEGER,
        model_id TEXT,
        thinking_level TEXT,
        duration_ms INTEGER,
        timestamp INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at);
    `);
  }

  createSession(
    model: ModelInfo = DEFAULT_MODEL,
    thinkingLevel: ThinkingLevel = 'default',
    title?: string,
    systemPrompt?: string,
    projectRoot?: string,
  ): ChatSession {
    const id = uuidv4();
    const now = Date.now();
    const normalizedThinking = coerceThinkingLevelForModel(thinkingLevel, model)
    const session: ChatSession = {
      id,
      title: title ?? `Session ${new Date(now).toISOString().slice(0, 16)}`,
      model,
      thinkingLevel: normalizedThinking,
      messages: [],
      systemPrompt: systemPrompt ?? this.defaultSystemPrompt(),
      tokenBudget: model.capabilities.maxContextTokens,
      usedTokens: 0,
      createdAt: now,
      updatedAt: now,
      projectRoot,
    };

    const window = new ContextWindow(model, normalizedThinking);
    this.sessions.set(id, { session, window });

    this.db.prepare(`
      INSERT INTO sessions (id, title, model_id, provider, thinking_level, system_prompt, token_budget, used_tokens, project_root, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, session.title, model.id, model.provider, normalizedThinking, session.systemPrompt, session.tokenBudget, 0, projectRoot ?? null, now, now);

    this.emit('session_created', session);
    return session;
  }

  switchModel(sessionId: string, newModel: ModelInfo, newThinkingLevel?: ThinkingLevel): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);

    const messagesPreserved = entry.session.messages.length;
    const level = coerceThinkingLevelForModel(newThinkingLevel ?? entry.session.thinkingLevel, newModel);

    entry.window.switchModel(newModel, level);
    entry.session.model = newModel;
    entry.session.thinkingLevel = level;
    entry.session.tokenBudget = newModel.capabilities.maxContextTokens;

    const state = entry.window.getState();
    entry.session.usedTokens = state.usedInputTokens;
    entry.session.updatedAt = Date.now();

    this.db.prepare(`
      UPDATE sessions SET model_id = ?, provider = ?, thinking_level = ?, token_budget = ?, used_tokens = ?, updated_at = ?
      WHERE id = ?
    `).run(newModel.id, newModel.provider, level, entry.session.tokenBudget, state.usedInputTokens, entry.session.updatedAt, sessionId);

    this.emit('model_switched', sessionId, newModel, messagesPreserved);
  }

  switchThinkingLevel(sessionId: string, level: ThinkingLevel): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);

    const requestedLevel = normalizeThinkingLevel(level)
    const normalizedLevel = coerceThinkingLevelForModel(requestedLevel, entry.session.model)
    if (requestedLevel !== 'default' && normalizedLevel === 'default') {
      throw new Error(`Model ${entry.session.model.id} does not support thinking`);
    }

    entry.window.switchThinkingLevel(normalizedLevel);
    entry.session.thinkingLevel = normalizedLevel;
    entry.session.updatedAt = Date.now();

    this.db.prepare(`
      UPDATE sessions SET thinking_level = ?, updated_at = ? WHERE id = ?
    `).run(normalizedLevel, entry.session.updatedAt, sessionId);

    this.emit('thinking_level_changed', sessionId, normalizedLevel);
  }

  async addMessage(sessionId: string, message: ChatMessage): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`Session not found: ${sessionId}`);

    await entry.window.addMessage(message);
    entry.session.messages.push(message);

    const state = entry.window.getState();
    entry.session.usedTokens = state.usedInputTokens;
    entry.session.updatedAt = Date.now();

    this.db.prepare(`
      INSERT INTO messages (id, session_id, role, content_json, raw_text, token_count, model_id, thinking_level, duration_ms, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(message.id, sessionId, message.role, JSON.stringify(message.content), message.rawText, message.tokenCount ?? null, message.model ?? null, message.thinkingLevel ?? null, message.durationMs ?? null, message.timestamp);

    this.db.prepare(`
      UPDATE sessions SET used_tokens = ?, updated_at = ? WHERE id = ?
    `).run(state.usedInputTokens, entry.session.updatedAt, sessionId);

    this.emit('message_added', sessionId, message);
  }

  setActiveSession(id: string | null): void {
    if (id !== null && !this.sessions.has(id)) {
      throw new Error(`Session not found: ${id}`);
    }
    this.activeSessionId = id;
  }

  getActiveSession(): ChatSession | null {
    if (!this.activeSessionId) return null;
    return this.sessions.get(this.activeSessionId)?.session ?? null
  }

  getSession(id: string): ChatSession | null {
    return this.sessions.get(id)?.session ?? null;
  }

  getContextWindow(id: string): ContextWindow | null {
    return this.sessions.get(id)?.window ?? null;
  }

  listSessions(): ChatSession[] {
    const sessions = Array.from(this.sessions.values()).map((e) => e.session);
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return sessions;
  }

  async loadAllFromDB(allModels: Map<string, ModelInfo>): Promise<void> {
    const rows = this.db.prepare(`SELECT * FROM sessions ORDER BY updated_at DESC`).all() as SessionRecord[];

    for (const row of rows) {
      // First try the model map passed in, then fall back to a list of all
      // models from any registered provider (if the model_id is in there).
      let model: ModelInfo | undefined = allModels.get(row.model_id)
      if (!model) {
        try {
          const { llmGateway } = await import('../llm/LLMGateway')
          const groups = await llmGateway.getAllModels()
          for (const g of groups) {
            const m = g.models.find((mm) => mm.id === row.model_id)
            if (m) { model = m; break }
          }
        } catch { /* ignore — we'll use DEFAULT_MODEL below */ }
      }
      if (!model) model = DEFAULT_MODEL
      const messages = this.loadMessagesFromDB(row.id)
      const session: ChatSession = {
        id: row.id,
        title: row.title,
        model,
        thinkingLevel: coerceThinkingLevelForModel(row.thinking_level as ThinkingLevel, model),
        messages,
        systemPrompt: row.system_prompt,
        tokenBudget: row.token_budget,
        usedTokens: row.used_tokens,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        projectRoot: row.project_root ?? undefined,
      };

      const window = new ContextWindow(model, session.thinkingLevel);
      // Sync token estimate from DB so the window reports correct usage immediately
      for (const msg of messages) {
        if (msg.tokenCount === undefined) {
          msg.tokenCount = row.used_tokens > 0
            ? estimateTokens(msg.rawText || JSON.stringify(msg.content))
            : 0
        }
        window.hydrateFromMessage(msg)
      }

      this.sessions.set(row.id, { session, window })
    }
  }

  private loadMessagesFromDB(sessionId: string): ChatMessage[] {
    const rows = this.db.prepare(`
      SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC
    `).all(sessionId) as MessageRecord[];

    return rows.map((row) => ({
      id: row.id,
      role: row.role as ChatMessage['role'],
      content: JSON.parse(row.content_json) as ChatMessage['content'],
      rawText: row.raw_text,
      timestamp: row.timestamp,
      tokenCount: row.token_count ?? undefined,
      model: row.model_id ?? undefined,
      thinkingLevel: (row.thinking_level as ThinkingLevel) ?? undefined,
      durationMs: row.duration_ms ?? undefined,
    }));
  }

  renameSession(id: string, title: string): void {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error(`Session not found: ${id}`);
    entry.session.title = title;
    entry.session.updatedAt = Date.now();
    this.db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`)
      .run(title, entry.session.updatedAt, id);
  }

  deleteSession(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;

    this.sessions.delete(id);
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);

    if (this.activeSessionId === id) {
      const remaining = this.listSessions();
      this.activeSessionId = remaining.length > 0 ? remaining[0].id : null;
    }

    this.emit('session_deleted', id);
  }

  private defaultSystemPrompt(): string {
    return `You are Codexa, an expert AI coding assistant integrated into a powerful IDE. You help users with:
- Writing, reviewing, and debugging code across all programming languages
- Explaining complex algorithms and architectures
- Refactoring and optimizing existing code
- Generating tests and documentation
- Navigating and understanding large codebases

Always provide clear, well-structured responses with code examples when relevant. Prioritize correctness and follow best practices.`;
  }

  close(): void {
    this.db.close();
  }
}

export const sessionManager = new SessionManager();
