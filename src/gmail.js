import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { db, getSetting, setSetting } from './db.js';

const MAX_BODY = 7000;
const MAX_LINKS = 80;

// Etiquetas aplicadas no Gmail por categoria (só ASCII, para evitar problema de codificação no IMAP).
export const LABELS = {
  recrutador: 'Jobpilot/Recrutador',
  entrevista: 'Jobpilot/Entrevista',
  alerta_vaga: 'Jobpilot/Alertas',
  candidatura: 'Jobpilot/Candidaturas',
  rejeicao: 'Jobpilot/Retorno negativo',
  golpe: 'Jobpilot/Suspeito',
};

function client() {
  const user = process.env.GMAIL_USER;
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!user || !pass) {
    throw new Error('Configure GMAIL_USER e GMAIL_APP_PASSWORD no arquivo .env');
  }
  return new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });
}

function extractLinks(html) {
  if (!html) return [];
  const links = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && links.length < MAX_LINKS) {
    const url = m[1].replace(/&amp;/g, '&');
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    if (!/^https?:/i.test(url) || seen.has(url)) continue;
    if (/unsubscribe|descadastr|cancelar.inscri|privacy|privacidade|help|ajuda|settings|preferenc/i.test(url + text)) continue;
    seen.add(url);
    links.push({ text: text.slice(0, 160), url });
  }
  return links;
}

/** Baixa os e-mails novos da caixa de entrada e guarda no banco. Devolve quantos entraram. */
export async function fetchNewEmails(log) {
  const imap = client();
  await imap.connect();
  let inserted = 0;
  try {
    const lock = await imap.getMailboxLock('INBOX');
    try {
      const last = getSetting('last_sync_at');
      const days = Number(process.env.FIRST_SYNC_DAYS || 14);
      const since = last ? new Date(new Date(last).getTime() - 24 * 3600e3) : new Date(Date.now() - days * 24 * 3600e3);
      const uids = await imap.search({ since }, { uid: true });
      log(`Gmail: ${uids.length} e-mails desde ${since.toLocaleDateString('pt-BR')}`);
      if (!uids.length) return 0;

      const exists = db.prepare('SELECT 1 FROM emails WHERE gmail_id = ?');
      const insert = db.prepare(`INSERT INTO emails (gmail_id, uid, from_name, from_addr, subject, date, body, links)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

      // Primeiro só os IDs, para não baixar de novo o que já temos.
      const toFetch = [];
      for await (const msg of imap.fetch(uids, { uid: true, emailId: true }, { uid: true })) {
        if (!exists.get(String(msg.emailId))) toFetch.push(msg.uid);
      }
      if (!toFetch.length) return 0;

      for await (const msg of imap.fetch(toFetch, { uid: true, emailId: true, source: true }, { uid: true })) {
        const parsed = await simpleParser(msg.source);
        const from = parsed.from?.value?.[0] || {};
        const text = (parsed.text || '').replace(/\n{3,}/g, '\n\n').slice(0, MAX_BODY);
        const links = extractLinks(parsed.html || '');
        insert.run(
          String(msg.emailId), msg.uid, from.name || '', (from.address || '').toLowerCase(),
          parsed.subject || '(sem assunto)', (parsed.date || new Date()).toISOString(), text, JSON.stringify(links),
        );
        inserted++;
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }
  setSetting('last_sync_at', new Date().toISOString());
  return inserted;
}

/** Aplica as etiquetas do Jobpilot nos e-mails já classificados. */
export async function applyLabels(log) {
  if (String(process.env.APPLY_LABELS || 'true') !== 'true') return 0;
  const rows = db.prepare(`SELECT id, uid, category FROM emails WHERE classified = 1 AND labeled = 0`).all();
  if (!rows.length) return 0;
  const imap = client();
  await imap.connect();
  let done = 0;
  try {
    const lock = await imap.getMailboxLock('INBOX');
    try {
      const mark = db.prepare('UPDATE emails SET labeled = 1 WHERE id = ?');
      for (const r of rows) {
        const label = LABELS[r.category];
        if (label) {
          try {
            await imap.messageFlagsAdd(String(r.uid), [label], { uid: true, useLabels: true });
            done++;
          } catch (e) {
            log(`Não consegui etiquetar o e-mail ${r.id}: ${e.message}`);
            continue;
          }
        }
        mark.run(r.id);
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }
  return done;
}
