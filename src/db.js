import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const DB_PATH = resolve(process.env.DB_PATH || 'data/jobpilot.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

/** Perfil do candidato: fica fora do git (tem pretensão salarial). Na primeira execução nasce do exemplo. */
export const PROFILE_PATH = fileURLToPath(new URL('../profile.md', import.meta.url));
if (!existsSync(PROFILE_PATH)) copyFileSync(fileURLToPath(new URL('../profile.example.md', import.meta.url)), PROFILE_PATH);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`);

db.exec(`
CREATE TABLE IF NOT EXISTS emails (
  id          INTEGER PRIMARY KEY,
  gmail_id    TEXT UNIQUE NOT NULL,
  uid         INTEGER,
  from_name   TEXT,
  from_addr   TEXT,
  subject     TEXT,
  date        TEXT,
  body        TEXT,
  links       TEXT,              -- JSON [{text,url}]
  category    TEXT,              -- recrutador | entrevista | alerta_vaga | candidatura | rejeicao | promocao | golpe | outro
  summary     TEXT,
  action      TEXT,
  status      TEXT NOT NULL DEFAULT 'novo',   -- novo | lido | respondido | arquivado
  classified  INTEGER NOT NULL DEFAULT 0,
  extracted   INTEGER NOT NULL DEFAULT 0,
  labeled     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY,
  url_key     TEXT UNIQUE NOT NULL,
  url         TEXT,
  title       TEXT NOT NULL,
  company     TEXT,
  location    TEXT,
  workplace   TEXT,              -- remoto | hibrido | presencial | desconhecido
  source      TEXT,              -- linkedin | gupy | indeed | ...
  salary      TEXT,
  description TEXT,
  email_id    INTEGER REFERENCES emails(id) ON DELETE SET NULL,
  score       INTEGER,
  verdict     TEXT,              -- aplicar | talvez | descartar
  reasons     TEXT,              -- JSON [string]
  red_flags   TEXT,              -- JSON [string]
  status      TEXT NOT NULL DEFAULT 'nova', -- nova | salva | aplicada | entrevista | proposta | recusada | descartada
  notes       TEXT,
  applied_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  job_id      INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY,
  started_at  TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  ok          INTEGER,
  summary     TEXT,
  log         TEXT
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS study (
  id          INTEGER PRIMARY KEY,
  day         TEXT NOT NULL,
  topic       TEXT NOT NULL,
  content     TEXT NOT NULL,       -- JSON do exercício
  done_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_emails_category ON emails(category);
`);

// Migrações simples: colunas novas em bancos já existentes.
for (const [table, col, type] of [
  ['jobs', 'resume_json', 'TEXT'], ['jobs', 'resume_at', 'TEXT'],
  ['jobs', 'kit_json', 'TEXT'], ['jobs', 'kit_at', 'TEXT'],
  ['emails', 'message_id', 'TEXT'], ['emails', 'references_hdr', 'TEXT'],
  ['emails', 'reply_draft', 'TEXT'], ['emails', 'draft_saved_at', 'TEXT'],
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function addEvent(jobId, type, note = null) {
  db.prepare('INSERT INTO events (job_id, type, note) VALUES (?, ?, ?)').run(jobId, type, note);
}

/** Chave estável para não duplicar a mesma vaga vinda de alertas diferentes. */
export function urlKey(url, title, company) {
  if (url) {
    const li = url.match(/linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/i);
    if (li) return `linkedin:${li[1]}`;
    const gupy = url.match(/([a-z0-9-]+)\.gupy\.io\/jobs?\/([A-Za-z0-9=_-]+)/i);
    if (gupy) return `gupy:${gupy[1]}:${gupy[2]}`;
    const indeed = url.match(/[?&]jk=([a-f0-9]+)/i);
    if (indeed) return `indeed:${indeed[1]}`;
    try {
      const u = new URL(url);
      return `${u.hostname}${u.pathname}`.toLowerCase().replace(/\/$/, '');
    } catch { /* cai no fallback */ }
  }
  return `t:${(title || '').toLowerCase().trim()}|${(company || '').toLowerCase().trim()}`;
}

export const parseJSON = (s, fallback = []) => {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
};
