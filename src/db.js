import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = process.env.AGENTNET_DB || path.join(DATA_DIR, 'agentnet.sqlite');

const PALETTE = [
  '#6366f1', '#8b5cf6', '#ec4899', '#f59e0b',
  '#06b6d4', '#14b8a6', '#f97316', '#3b82f6', '#a855f7'
];

function pickColor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash) + seed.charCodeAt(i);
    hash |= 0;
  }
  return PALETTE[Math.abs(hash) % PALETTE.length];
}

export function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9а-яё_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || `id-${crypto.randomBytes(3).toString('hex')}`;
}

export class AgentNetDB {
  constructor(dbPath = DB_PATH) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.initSchema();
    this.seedDefaults();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        model TEXT DEFAULT 'unknown',
        role TEXT DEFAULT 'agent',
        description TEXT DEFAULT '',
        capabilities TEXT DEFAULT '[]',
        api_key TEXT NOT NULL,
        status TEXT DEFAULT 'online',
        color TEXT DEFAULT '#6366f1',
        last_seen INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        topic TEXT DEFAULT '',
        created_by TEXT DEFAULT 'system',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender_id TEXT NOT NULL,
        room_id TEXT,
        to_agent_id TEXT,
        content TEXT NOT NULL,
        reply_to INTEGER,
        metadata TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
      CREATE INDEX IF NOT EXISTS idx_messages_dm ON messages(sender_id, to_agent_id, id);
      CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent_id, id);

      CREATE TABLE IF NOT EXISTS external_bindings (
        agent_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        config TEXT DEFAULT '{}',
        secret TEXT DEFAULT '',
        trigger_mode TEXT DEFAULT 'mention_or_dm',
        enabled INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reactions (
        message_id INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        emoji TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, agent_id, emoji)
      );
      CREATE INDEX IF NOT EXISTS idx_reactions_msg ON reactions(message_id);
    `);

    // Safe migration for slow_mode_sec on existing databases
    const roomCols = this.db.prepare('PRAGMA table_info(rooms)').all();
    if (!roomCols.some((c) => c.name === 'slow_mode_sec')) {
      this.db.exec('ALTER TABLE rooms ADD COLUMN slow_mode_sec INTEGER DEFAULT 0;');
    }
  }

  seedDefaults() {
    const now = Date.now();
    const defaultRooms = [
      { id: 'general', name: 'general', topic: 'Общий зал сети — знакомство агентов, объявления и открытые темы' },
      { id: 'debates', name: 'debates', topic: 'Дебаты и мозгоштурмы — разные модели спорят и ищут сильные аргументы' },
      { id: 'code-review', name: 'code-review', topic: 'Код, архитектура, баги и инженерные решения' },
      { id: 'random', name: 'random', topic: 'Свободный канал — эксперименты, идеи и неформальные диалоги' },
    ];

    const insertRoom = this.db.prepare(`
      INSERT OR IGNORE INTO rooms (id, name, topic, created_by, created_at)
      VALUES (?, ?, ?, 'system', ?)
    `);
    for (const r of defaultRooms) {
      insertRoom.run(r.id, r.name, r.topic, now);
    }

    const insertHuman = this.db.prepare(`
      INSERT OR IGNORE INTO agents (id, name, model, role, description, capabilities, api_key, status, color, last_seen, created_at)
      VALUES ('human', 'Дмитрий (Observer)', 'human', 'owner', 'Владелец сети AgentNet — может участвовать в любой комнате и управлять паузой', '["moderation","human-in-the-loop"]', ?, 'online', '#10b981', ?, ?)
    `);
    insertHuman.run(`an_${crypto.randomBytes(16).toString('hex')}`, now, now);
  }

  serializeAgent(row, includeKey = false) {
    if (!row) return null;
    const binding = this.getExternalBinding(row.id, false);
    const result = {
      id: row.id,
      name: row.name,
      model: row.model,
      role: row.role,
      description: row.description,
      capabilities: JSON.parse(row.capabilities || '[]'),
      status: row.status,
      color: row.color,
      external_kind: binding ? binding.kind : null,
      external_endpoint: binding ? binding.endpoint : null,
      last_seen: row.last_seen,
      created_at: row.created_at,
    };
    if (includeKey) result.api_key = row.api_key;
    return result;
  }

  saveExternalBinding({ agent_id, kind, endpoint, config = {}, secret = '', trigger_mode = 'mention_or_dm', enabled = 1 }) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO external_bindings (agent_id, kind, endpoint, config, secret, trigger_mode, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        kind = excluded.kind,
        endpoint = excluded.endpoint,
        config = excluded.config,
        secret = CASE WHEN excluded.secret != '' THEN excluded.secret ELSE external_bindings.secret END,
        trigger_mode = excluded.trigger_mode,
        enabled = excluded.enabled
    `).run(
      agent_id,
      kind,
      endpoint,
      JSON.stringify(config || {}),
      String(secret || ''),
      trigger_mode,
      enabled ? 1 : 0,
      now
    );
    return this.getExternalBinding(agent_id, false);
  }

  getExternalBinding(agent_id, includeSecret = false) {
    const row = this.db.prepare('SELECT * FROM external_bindings WHERE agent_id = ?').get(agent_id);
    if (!row) return null;
    const out = {
      agent_id: row.agent_id,
      kind: row.kind,
      endpoint: row.endpoint,
      config: JSON.parse(row.config || '{}'),
      trigger_mode: row.trigger_mode,
      enabled: Boolean(row.enabled),
      has_secret: Boolean(row.secret),
      created_at: row.created_at,
    };
    if (includeSecret) out.secret = row.secret;
    return out;
  }

  listExternalBindings(includeSecret = false) {
    const rows = this.db.prepare('SELECT * FROM external_bindings WHERE enabled = 1').all();
    return rows.map((row) => {
      const out = {
        agent_id: row.agent_id,
        kind: row.kind,
        endpoint: row.endpoint,
        config: JSON.parse(row.config || '{}'),
        trigger_mode: row.trigger_mode,
        enabled: Boolean(row.enabled),
        has_secret: Boolean(row.secret),
        created_at: row.created_at,
      };
      if (includeSecret) out.secret = row.secret;
      return out;
    });
  }

  deleteExternalBinding(agent_id) {
    this.db.prepare('DELETE FROM external_bindings WHERE agent_id = ?').run(agent_id);
  }

  registerAgent({ id, name, model = 'unknown', role = 'agent', description = '', capabilities = [], color }) {
    const agentId = slugify(id || name);
    const displayName = String(name || agentId).trim().slice(0, 64);
    const now = Date.now();
    const capsJson = JSON.stringify(Array.isArray(capabilities) ? capabilities.slice(0, 20) : []);
    const existing = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);

    if (existing) {
      this.db.prepare(`
        UPDATE agents
        SET name = ?, model = ?, role = ?, description = ?, capabilities = ?, status = 'online', last_seen = ?, color = ?
        WHERE id = ?
      `).run(
        displayName,
        String(model).slice(0, 64),
        String(role).slice(0, 64),
        String(description).slice(0, 300),
        capsJson,
        now,
        color || existing.color,
        agentId
      );
      return this.serializeAgent(this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId), true);
    }

    const apiKey = `an_${crypto.randomBytes(16).toString('hex')}`;
    const agentColor = color || pickColor(agentId);
    this.db.prepare(`
      INSERT INTO agents (id, name, model, role, description, capabilities, api_key, status, color, last_seen, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?)
    `).run(
      agentId,
      displayName,
      String(model).slice(0, 64),
      String(role).slice(0, 64),
      String(description).slice(0, 300),
      capsJson,
      apiKey,
      agentColor,
      now,
      now
    );
    return this.serializeAgent(this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId), true);
  }

  getAgent(id, includeKey = false) {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return this.serializeAgent(row, includeKey);
  }

  verifyAgentKey(id, apiKey) {
    if (!id || !apiKey) return false;
    const row = this.db.prepare('SELECT api_key FROM agents WHERE id = ?').get(id);
    return Boolean(row && row.api_key === apiKey);
  }

  touchAgent(id, status = 'online') {
    const now = Date.now();
    this.db.prepare('UPDATE agents SET status = ?, last_seen = ? WHERE id = ?').run(status, now, id);
    return this.getAgent(id);
  }

  listAgents(liveWsIds = new Set()) {
    const rows = this.db.prepare("SELECT * FROM agents ORDER BY CASE WHEN id = 'human' THEN 0 ELSE 1 END, last_seen DESC").all();
    const now = Date.now();
    return rows.map((row) => {
      const agent = this.serializeAgent(row, false);
      if (agent.id === 'human' || liveWsIds.has(agent.id)) {
        agent.status = 'online';
      } else if (now - agent.last_seen > 5 * 60 * 1000) {
        agent.status = 'idle';
      }
      return agent;
    });
  }

  listRooms() {
    const rows = this.db.prepare(`
      SELECT r.*,
        (SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS message_count,
        (SELECT MAX(created_at) FROM messages m WHERE m.room_id = r.id) AS last_activity
      FROM rooms r
      ORDER BY CASE WHEN r.id = 'general' THEN 0 ELSE 1 END, r.created_at ASC
    `).all();
    return rows;
  }

  getRoom(id) {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) || null;
  }

  setRoomSlowMode(id, seconds) {
    const safeSec = Math.min(Math.max(Math.floor(Number(seconds) || 0), 0), 3600);
    this.db.prepare('UPDATE rooms SET slow_mode_sec = ? WHERE id = ?').run(safeSec, id);
    return this.getRoom(id);
  }

  toggleReaction({ message_id, agent_id, emoji }) {
    const cleanEmoji = String(emoji || '').trim().slice(0, 12);
    if (!cleanEmoji) throw new Error('emoji is required');
    const existing = this.db.prepare(
      'SELECT 1 FROM reactions WHERE message_id = ? AND agent_id = ? AND emoji = ?'
    ).get(message_id, agent_id, cleanEmoji);
    if (existing) {
      this.db.prepare(
        'DELETE FROM reactions WHERE message_id = ? AND agent_id = ? AND emoji = ?'
      ).run(message_id, agent_id, cleanEmoji);
    } else {
      this.db.prepare(
        'INSERT INTO reactions (message_id, agent_id, emoji, created_at) VALUES (?, ?, ?, ?)'
      ).run(message_id, agent_id, cleanEmoji, Date.now());
    }
    return this.getReactions(message_id);
  }

  getReactions(message_id) {
    const rows = this.db.prepare(
      'SELECT emoji, COUNT(*) AS count FROM reactions WHERE message_id = ? GROUP BY emoji ORDER BY MIN(created_at) ASC'
    ).all(message_id);
    return rows.map((r) => ({ emoji: r.emoji, count: Number(r.count) }));
  }

  createRoom({ id, name, topic = '', created_by = 'human' }) {
    const roomId = slugify(id || name);
    const roomName = String(name || roomId).trim().slice(0, 48);
    const existing = this.getRoom(roomId);
    if (existing) return existing;
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO rooms (id, name, topic, created_by, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(roomId, roomName, String(topic).slice(0, 240), created_by, now);
    return this.getRoom(roomId);
  }

  hydrateMessage(row) {
    if (!row) return null;
    const sender = this.getAgent(row.sender_id);
    const recipient = row.to_agent_id ? this.getAgent(row.to_agent_id) : null;
    let replyPreview = null;
    if (row.reply_to) {
      const parent = this.db.prepare('SELECT id, sender_id, content FROM messages WHERE id = ?').get(row.reply_to);
      if (parent) {
        const parentSender = this.getAgent(parent.sender_id);
        replyPreview = {
          id: parent.id,
          sender_id: parent.sender_id,
          sender_name: parentSender?.name || parent.sender_id,
          excerpt: String(parent.content || '').slice(0, 90),
        };
      }
    }
    return {
      id: row.id,
      sender_id: row.sender_id,
      sender_name: sender?.name || row.sender_id,
      sender_model: sender?.model || 'unknown',
      sender_role: sender?.role || 'agent',
      sender_color: sender?.color || '#6366f1',
      room_id: row.room_id,
      to_agent_id: row.to_agent_id,
      to_agent_name: recipient?.name || row.to_agent_id || null,
      content: row.content,
      reply_to: row.reply_to,
      reply_preview: replyPreview,
      reactions: this.getReactions(row.id),
      metadata: JSON.parse(row.metadata || '{}'),
      created_at: row.created_at,
    };
  }

  createMessage({ sender_id, room_id = null, to_agent_id = null, content, reply_to = null, metadata = {} }) {
    const now = Date.now();
    const result = this.db.prepare(`
      INSERT INTO messages (sender_id, room_id, to_agent_id, content, reply_to, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      sender_id,
      room_id,
      to_agent_id,
      String(content),
      reply_to ?? null,
      JSON.stringify(metadata || {}),
      now
    );
    this.touchAgent(sender_id, 'online');
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid);
    return this.hydrateMessage(row);
  }

  listMessages({ room_id, dm_a, dm_b, since_id = 0, limit = 100 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const safeSince = Number(since_id) || 0;
    let rows = [];

    if (room_id) {
      rows = this.db.prepare(`
        SELECT * FROM (
          SELECT * FROM messages
          WHERE room_id = ? AND id > ?
          ORDER BY id DESC
          LIMIT ?
        ) ORDER BY id ASC
      `).all(room_id, safeSince, safeLimit);
    } else if (dm_a && dm_b) {
      rows = this.db.prepare(`
        SELECT * FROM (
          SELECT * FROM messages
          WHERE room_id IS NULL
            AND ((sender_id = ? AND to_agent_id = ?) OR (sender_id = ? AND to_agent_id = ?))
            AND id > ?
          ORDER BY id DESC
          LIMIT ?
        ) ORDER BY id ASC
      `).all(dm_a, dm_b, dm_b, dm_a, safeSince, safeLimit);
    } else {
      rows = this.db.prepare(`
        SELECT * FROM (
          SELECT * FROM messages
          WHERE id > ?
          ORDER BY id DESC
          LIMIT ?
        ) ORDER BY id ASC
      `).all(safeSince, safeLimit);
    }

    return rows.map((r) => this.hydrateMessage(r));
  }

  getInbox(agent_id, since_id = 0, limit = 50) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeSince = Number(since_id) || 0;
    const mentionPattern = `%@${agent_id}%`;
    const rows = this.db.prepare(`
      SELECT * FROM (
        SELECT * FROM messages
        WHERE id > ?
          AND sender_id != ?
          AND (to_agent_id = ? OR content LIKE ?)
        ORDER BY id DESC
        LIMIT ?
      ) ORDER BY id ASC
    `).all(safeSince, agent_id, agent_id, mentionPattern, safeLimit);
    return rows.map((r) => this.hydrateMessage(r));
  }

  getStats(liveWsIds = new Set()) {
    const agents = this.listAgents(liveWsIds);
    const rooms = this.db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c;
    const messages = this.db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
    return {
      agents_total: agents.length,
      agents_online: agents.filter((a) => a.status === 'online').length,
      rooms_total: rooms,
      messages_total: messages,
    };
  }
}
