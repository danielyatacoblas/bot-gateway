import { DatabaseSync } from "node:sqlite";
import type {
  ConversationInfo,
  ConversationMode,
  Job,
  JobKind,
  JobStatus,
  Queue,
  Store,
  Turn,
  TurnReply,
} from "./contracts.ts";
import { type Channel, type InboundMessage, inboundKey } from "./message.ts";

export interface SqliteOptions {
  /** Ruta del archivo, o ":memory:" para pruebas. */
  path: string;
  /** Intentos antes de marcar un trabajo como `dead`. */
  maxAttempts?: number;
  /** Espera base del reintento; crece x2 por intento hasta `maxBackoffMs`. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS processed_events (
  key         TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('inbound', 'outbound')),
  dedupe_key  TEXT UNIQUE,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'processing', 'done', 'dead')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  run_after   INTEGER NOT NULL,
  locked_at   INTEGER,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (kind, status, run_after, id);
CREATE TABLE IF NOT EXISTS turns (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  contact_id      TEXT NOT NULL,
  channel         TEXT NOT NULL,
  role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text            TEXT NOT NULL,
  message_id      TEXT,
  model           TEXT,
  input_tokens    INTEGER,
  output_tokens   INTEGER,
  provider        TEXT,
  cost_usd        REAL NOT NULL DEFAULT 0,
  equivalent_usd  REAL NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_conversation ON turns (conversation_id, id);
CREATE INDEX IF NOT EXISTS turns_created ON turns (created_at);
CREATE TABLE IF NOT EXISTS conversations (
  id             TEXT PRIMARY KEY,
  channel        TEXT NOT NULL,
  contact_id     TEXT NOT NULL,
  mode           TEXT NOT NULL DEFAULT 'bot' CHECK (mode IN ('bot', 'human')),
  reply_context  TEXT,
  last_at        INTEGER NOT NULL
);
`;

type TurnRow = {
  conversationId: string;
  contactId: string;
  channel: Channel;
  role: Turn["role"];
  text: string;
  messageId: string | null;
  reply?: TurnReply;
  nowMs: number;
};

const CONVERSATION_SELECT = `
  SELECT c.id, c.channel, c.contact_id, c.mode, c.reply_context, c.last_at,
    COUNT(t.id) AS turns, COALESCE(SUM(t.cost_usd), 0) AS cost_usd,
    COALESCE(SUM(t.equivalent_usd), 0) AS equivalent_usd
  FROM conversations c LEFT JOIN turns t ON t.conversation_id = c.id`;

type ConversationRow = {
  id: string;
  channel: Channel;
  contact_id: string;
  mode: ConversationMode;
  reply_context: string | null;
  last_at: number;
  turns: number;
  cost_usd: number;
  equivalent_usd: number;
};

function toConversation(r: ConversationRow): ConversationInfo {
  return {
    id: r.id,
    channel: r.channel,
    contactId: r.contact_id,
    mode: r.mode,
    turns: r.turns,
    costUsd: r.cost_usd,
    equivalentUsd: r.equivalent_usd,
    lastAt: new Date(r.last_at).toISOString(),
    ...(r.reply_context ? { replyContext: JSON.parse(r.reply_context) } : {}),
  };
}

/** Store + Queue sobre SQLite (`node:sqlite`, sin dependencias nativas). */
export class SqliteBackend implements Store, Queue {
  readonly db: DatabaseSync;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(opts: SqliteOptions) {
    this.db = new DatabaseSync(opts.path);
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 60_000;
    if (opts.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ---- Store ----

  acceptInbound(msg: InboundMessage, nowMs: number): boolean {
    // El payload crudo no se persiste: puede traer datos personales.
    const { raw: _raw, ...clean } = msg;
    return this.tx(() => {
      const seen = this.db
        .prepare("INSERT OR IGNORE INTO processed_events (key, received_at) VALUES (?, ?)")
        .run(inboundKey(msg), nowMs);
      if (seen.changes === 0) return false;
      this.insertJob("inbound", null, clean, nowMs);
      return true;
    });
  }

  history(conversationId: string, limit: number): Turn[] {
    const rows = this.db
      .prepare(
        `SELECT role, text, created_at FROM turns WHERE conversation_id = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(conversationId, limit) as { role: Turn["role"]; text: string; created_at: number }[];
    return rows.reverse().map((r) => ({
      role: r.role,
      text: r.text,
      at: new Date(r.created_at).toISOString(),
    }));
  }

  commitTurn(args: {
    inboundJobId: number;
    message: InboundMessage;
    userText: string;
    reply?: TurnReply;
    nowMs: number;
  }): void {
    const { inboundJobId, message, userText, reply, nowMs } = args;
    const base = {
      conversationId: message.conversationId,
      contactId: message.contactId,
      channel: message.channel,
      nowMs,
    };
    this.tx(() => {
      this.upsertConversation(message, nowMs);
      this.insertTurn({ ...base, role: "user", text: userText, messageId: message.id });
      if (reply) {
        this.insertTurn({ ...base, role: "assistant", text: reply.text, messageId: null, reply });
        this.insertJob("outbound", reply.message.idempotencyKey, reply.message, nowMs);
      }
      this.complete(inboundJobId, nowMs);
    });
  }

  commitReply(args: { reply: TurnReply; nowMs: number }): void {
    const { reply, nowMs } = args;
    const conv = this.conversation(reply.message.conversationId);
    if (!conv) throw new Error(`conversación ${reply.message.conversationId} no existe`);
    this.tx(() => {
      this.insertTurn({
        conversationId: conv.id,
        contactId: conv.contactId,
        channel: conv.channel,
        role: "assistant",
        text: reply.text,
        messageId: null,
        reply,
        nowMs,
      });
      this.insertJob("outbound", reply.message.idempotencyKey, reply.message, nowMs);
      this.db.prepare("UPDATE conversations SET last_at = ? WHERE id = ?").run(nowMs, conv.id);
    });
  }

  private upsertConversation(message: InboundMessage, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO conversations (id, channel, contact_id, reply_context, last_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET reply_context = excluded.reply_context,
           last_at = excluded.last_at`,
      )
      .run(
        message.conversationId,
        message.channel,
        message.contactId,
        message.replyContext ? JSON.stringify(message.replyContext) : null,
        nowMs,
      );
  }

  private insertTurn(t: TurnRow): void {
    const usage = t.reply?.usage;
    this.db
      .prepare(
        `INSERT INTO turns (conversation_id, contact_id, channel, role, text, message_id,
           model, input_tokens, output_tokens, provider, cost_usd, equivalent_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.conversationId,
        t.contactId,
        t.channel,
        t.role,
        t.text,
        t.messageId,
        usage?.model ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.provider ?? null,
        t.reply?.costUsd ?? 0,
        t.reply?.equivalentUsd ?? 0,
        t.nowMs,
      );
  }

  conversation(id: string): ConversationInfo | undefined {
    const row = this.db.prepare(`${CONVERSATION_SELECT} WHERE c.id = ? GROUP BY c.id`).get(id);
    return row ? toConversation(row as ConversationRow) : undefined;
  }

  listConversations(limit: number): ConversationInfo[] {
    const rows = this.db
      .prepare(`${CONVERSATION_SELECT} GROUP BY c.id ORDER BY c.last_at DESC LIMIT ?`)
      .all(limit) as ConversationRow[];
    return rows.map(toConversation);
  }

  setMode(conversationId: string, mode: ConversationMode, nowMs: number): void {
    const res = this.db
      .prepare("UPDATE conversations SET mode = ?, last_at = ? WHERE id = ?")
      .run(mode, nowMs, conversationId);
    if (Number(res.changes) === 0) throw new Error(`conversación ${conversationId} no existe`);
  }

  costSince(sinceMs: number): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM turns WHERE created_at >= ?")
      .get(sinceMs) as { usd: number };
    return row.usd;
  }

  private insertJob(kind: JobKind, dedupeKey: string | null, payload: unknown, nowMs: number) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (kind, dedupe_key, payload, run_after, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, dedupeKey, JSON.stringify(payload), nowMs, nowMs, nowMs);
  }

  // ---- Queue ----

  claim<T>(kind: JobKind, nowMs: number): Job<T> | undefined {
    return this.tx(() => {
      const row = this.db
        .prepare(
          `SELECT id, payload, attempts FROM jobs
           WHERE kind = ? AND status = 'pending' AND run_after <= ?
           ORDER BY id LIMIT 1`,
        )
        .get(kind, nowMs) as { id: number; payload: string; attempts: number } | undefined;
      if (!row) return undefined;
      this.db
        .prepare(
          "UPDATE jobs SET status = 'processing', locked_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(nowMs, nowMs, row.id);
      return { id: row.id, kind, payload: JSON.parse(row.payload) as T, attempts: row.attempts };
    });
  }

  complete(id: number, nowMs = Date.now()): void {
    this.db
      .prepare("UPDATE jobs SET status = 'done', locked_at = NULL, updated_at = ? WHERE id = ?")
      .run(nowMs, id);
  }

  fail(id: number, error: string, nowMs: number, opts: { permanent?: boolean } = {}): JobStatus {
    return this.tx(() => {
      const row = this.db.prepare("SELECT attempts FROM jobs WHERE id = ?").get(id) as
        | { attempts: number }
        | undefined;
      if (!row) throw new Error(`trabajo ${id} no existe`);
      const attempts = row.attempts + 1;
      const status: JobStatus = opts.permanent || attempts >= this.maxAttempts ? "dead" : "pending";
      const backoff = Math.min(this.baseBackoffMs * 2 ** (attempts - 1), this.maxBackoffMs);
      this.db
        .prepare(
          `UPDATE jobs SET status = ?, attempts = ?, run_after = ?, locked_at = NULL,
             last_error = ?, updated_at = ? WHERE id = ?`,
        )
        .run(status, attempts, nowMs + backoff, error.slice(0, 500), nowMs, id);
      return status;
    });
  }

  requeueStale(nowMs: number, staleMs: number): number {
    const res = this.db
      .prepare(
        `UPDATE jobs SET status = 'pending', attempts = attempts + 1, locked_at = NULL,
           updated_at = ? WHERE status = 'processing' AND locked_at < ?`,
      )
      .run(nowMs, nowMs - staleMs);
    return Number(res.changes);
  }

  count(kind: JobKind, status: JobStatus): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status = ?")
      .get(kind, status) as { n: number };
    return row.n;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}
