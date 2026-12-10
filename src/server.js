import express from 'express';
import { readFileSync, writeFileSync } from 'node:fs';
import { db, addEvent, urlKey, parseJSON, PROFILE_PATH } from './db.js';
import { existsSync } from 'node:fs';
import { runSync, isRunning } from './pipeline.js';
import { scoreJobs } from './triage.js';
import { fetchJobDescription } from './jobpage.js';
import { tailorResume, buildResumePdf, resumePdfPath, loadMaster } from './resume.js';
import { generateKit, draftReply, generateStudy } from './assist.js';
import { startAssistedApply, stopAssistedApply, fillerStatus } from './filler.js';
import { saveReplyDraft } from './gmail.js';

const app = express();
app.use(express.json());
app.use(express.static(new URL('../public', import.meta.url).pathname));

const JOB_STATUSES = ['nova', 'salva', 'aplicada', 'entrevista', 'proposta', 'recusada', 'descartada'];
const EMAIL_STATUSES = ['novo', 'lido', 'respondido', 'arquivado'];
const PROFILE = PROFILE_PATH;

const jobOut = (j) => {
  if (!j) return j;
  const { resume_json: rj, kit_json: kj, ...rest } = j;
  const r = parseJSON(rj, null);
  return {
    ...rest,
    reasons: parseJSON(j.reasons),
    red_flags: parseJSON(j.red_flags),
    kit: kj ? { ...parseJSON(kj, {}), at: j.kit_at } : null,
    resume: r && { headline: r.headline, highlights: r.highlights, gaps: r.gaps, at: j.resume_at, pdf: existsSync(resumePdfPath(j.id)) },
  };
};

// ---- Visão geral ----------------------------------------------------------
app.get('/api/stats', (_req, res) => {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const byStatus = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM jobs GROUP BY status').all().map((r) => [r.status, r.n]));
  const byCategory = Object.fromEntries(db.prepare('SELECT category, COUNT(*) n FROM emails WHERE category IS NOT NULL GROUP BY category').all().map((r) => [r.category, r.n]));
  const perDay = db.prepare(`SELECT date(created_at) d, COUNT(*) n, SUM(score >= 80) top FROM jobs
                             WHERE created_at >= date('now', '-13 days') GROUP BY d ORDER BY d`).all();
  res.json({
    byStatus,
    byCategory,
    perDay,
    newToday: one(`SELECT COUNT(*) n FROM jobs WHERE date(created_at) = date('now')`).n,
    topPending: one(`SELECT COUNT(*) n FROM jobs WHERE status = 'nova' AND score >= 80`).n,
    avgScore: one(`SELECT ROUND(AVG(score)) n FROM jobs WHERE score IS NOT NULL`).n,
    recruiterUnread: one(`SELECT COUNT(*) n FROM emails WHERE category IN ('recrutador','entrevista') AND status = 'novo'`).n,
    appliedWeek: one(`SELECT COUNT(*) n FROM jobs WHERE applied_at >= datetime('now', '-7 days')`).n,
    lastRun: one('SELECT * FROM runs ORDER BY id DESC LIMIT 1') || null,
    running: isRunning(),
  });
});

// ---- Vagas ---------------------------------------------------------------
app.get('/api/jobs', (req, res) => {
  const { status, min, q, source, sort } = req.query;
  const where = [];
  const params = [];
  if (status) {
    const list = String(status).split(',').filter((s) => JOB_STATUSES.includes(s));
    if (list.length) { where.push(`status IN (${list.map(() => '?').join(',')})`); params.push(...list); }
  }
  if (min) { where.push('COALESCE(score, 0) >= ?'); params.push(Number(min)); }
  if (source) { where.push('source = ?'); params.push(String(source)); }
  if (q) { where.push('(title LIKE ? OR company LIKE ? OR location LIKE ?)'); const like = `%${q}%`; params.push(like, like, like); }
  const order = sort === 'recentes' ? 'created_at DESC' : 'score IS NULL, score DESC, created_at DESC';
  const rows = db.prepare(`SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT 500`).all(...params);
  res.json(rows.map(jobOut));
});

app.get('/api/jobs/:id', (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  const events = db.prepare('SELECT * FROM events WHERE job_id = ? ORDER BY id DESC').all(job.id);
  const email = job.email_id ? db.prepare('SELECT id, subject, from_addr, date FROM emails WHERE id = ?').get(job.email_id) : null;
  res.json({ ...jobOut(job), events, email });
});

app.post('/api/jobs', (req, res) => {
  const { title, company, url, location, workplace = 'desconhecido', salary, notes } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Informe o título da vaga' });
  try {
    const r = db.prepare(`INSERT INTO jobs (url_key, url, title, company, location, workplace, source, salary, notes, status)
                          VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, 'salva') RETURNING id`)
      .get(urlKey(url, title, company), url || null, title, company || null, location || null, workplace, salary || null, notes || null);
    addEvent(r.id, 'criada', 'Adicionada manualmente');
    res.status(201).json(jobOut(db.prepare('SELECT * FROM jobs WHERE id = ?').get(r.id)));
  } catch (e) {
    res.status(409).json({ error: 'Essa vaga já está cadastrada' });
  }
});

app.patch('/api/jobs/:id', (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  const { status, notes } = req.body || {};
  if (status !== undefined) {
    if (!JOB_STATUSES.includes(status)) return res.status(400).json({ error: 'Status inválido' });
    if (status !== job.status) {
      db.prepare(`UPDATE jobs SET status = ?, applied_at = CASE WHEN ? = 'aplicada' AND applied_at IS NULL THEN datetime('now') ELSE applied_at END,
                  updated_at = datetime('now') WHERE id = ?`).run(status, status, job.id);
      addEvent(job.id, 'status', `${job.status} → ${status}`);
    }
  }
  if (notes !== undefined) {
    db.prepare(`UPDATE jobs SET notes = ?, updated_at = datetime('now') WHERE id = ?`).run(notes, job.id);
  }
  res.json(jobOut(db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id)));
});

// ---- Descrição e currículo sob medida ------------------------------------------
app.post('/api/jobs/:id/description', async (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  let description = String(req.body?.description || '').trim();
  if (!description && req.body?.fetch) {
    description = (await fetchJobDescription(job.url)) || '';
    if (!description) return res.status(422).json({ error: 'Não consegui ler a página da vaga (pode exigir login). Copie a descrição no site e cole aqui.' });
  }
  if (description.length < 80) return res.status(400).json({ error: 'Descrição muito curta' });
  // Com a descrição completa, a nota fica mais precisa: avalia de novo.
  db.prepare(`UPDATE jobs SET description = ?, score = NULL, updated_at = datetime('now') WHERE id = ?`).run(description.slice(0, 12000), job.id);
  addEvent(job.id, 'descricao', 'Descrição da vaga adicionada');
  await scoreJobs(() => {}).catch(() => {});
  res.json(jobOut(db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id)));
});

const generating = new Set();
app.post('/api/jobs/:id/resume', async (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  if (generating.has(job.id)) return res.status(409).json({ error: 'Já estou gerando o currículo desta vaga' });
  generating.add(job.id);
  try {
    const tailored = await tailorResume(job);
    await buildResumePdf(job.id, tailored);
    db.prepare(`UPDATE jobs SET resume_json = ?, resume_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(tailored), job.id);
    addEvent(job.id, 'curriculo', job.description ? 'Currículo sob medida gerado' : 'Currículo sob medida gerado (só pelo título)');
    res.json(jobOut(db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id)));
  } catch (e) {
    res.status(500).json({ error: `Não consegui gerar o currículo: ${e.message}` });
  } finally {
    generating.delete(job.id);
  }
});

app.get('/api/jobs/:id/resume.pdf', (req, res) => {
  const job = db.prepare('SELECT id, company FROM jobs WHERE id = ?').get(req.params.id);
  const pdf = job && resumePdfPath(job.id);
  if (!pdf || !existsSync(pdf)) return res.status(404).json({ error: 'Currículo ainda não gerado' });
  const name = String(loadMaster().name || 'Curriculo').toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  const company = (job.company || 'vaga').replace(/[^\p{L}\p{N} ]/gu, '').trim();
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(`Curriculo - ${name} - ${company}.pdf`)}`);
  // Em produção o arquivo fica em ~/.local/share/jobpilot: sem isso, o `send` trata ".local" como dotfile e devolve 404.
  res.sendFile(pdf, { dotfiles: 'allow' });
});

// ---- Kit de candidatura e preenchimento assistido ---------------------------------
const loadJob = (id) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);

async function ensureKit(job) {
  if (job.kit_json) return parseJSON(job.kit_json, {});
  const kit = await generateKit(job);
  db.prepare(`UPDATE jobs SET kit_json = ?, kit_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(JSON.stringify(kit), job.id);
  addEvent(job.id, 'kit', 'Kit de candidatura gerado');
  return kit;
}

app.post('/api/jobs/:id/kit', async (req, res) => {
  const job = loadJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  try {
    db.prepare('UPDATE jobs SET kit_json = NULL WHERE id = ?').run(job.id);
    await ensureKit({ ...job, kit_json: null });
    res.json(jobOut(loadJob(job.id)));
  } catch (e) {
    res.status(500).json({ error: `Não consegui gerar o kit: ${e.message}` });
  }
});

app.post('/api/jobs/:id/apply', async (req, res) => {
  const job = loadJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Vaga não encontrada' });
  try {
    if (!existsSync(resumePdfPath(job.id))) {
      const tailored = await tailorResume(job);
      await buildResumePdf(job.id, tailored);
      db.prepare(`UPDATE jobs SET resume_json = ?, resume_at = datetime('now') WHERE id = ?`).run(JSON.stringify(tailored), job.id);
      addEvent(job.id, 'curriculo', 'Currículo sob medida gerado para o preenchimento');
    }
    const kit = await ensureKit(job);
    res.json(await startAssistedApply({ job, kit, pdf: resumePdfPath(job.id) }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/filler', (_req, res) => res.json(fillerStatus() || { active: false }));
app.post('/api/filler/stop', async (_req, res) => { await stopAssistedApply(); res.json({ ok: true }); });

// ---- Rascunhos de resposta ---------------------------------------------------------
app.post('/api/emails/:id/draft', async (req, res) => {
  const email = db.prepare('SELECT * FROM emails WHERE id = ?').get(req.params.id);
  if (!email) return res.status(404).json({ error: 'E-mail não encontrado' });
  try {
    const body = await draftReply(email);
    db.prepare('UPDATE emails SET reply_draft = ? WHERE id = ?').run(body, email.id);
    res.json({ body });
  } catch (e) {
    res.status(500).json({ error: `Não consegui escrever a resposta: ${e.message}` });
  }
});

app.post('/api/emails/:id/draft/save', async (req, res) => {
  const email = db.prepare('SELECT * FROM emails WHERE id = ?').get(req.params.id);
  if (!email) return res.status(404).json({ error: 'E-mail não encontrado' });
  const body = String(req.body?.body || '').trim();
  if (body.length < 10) return res.status(400).json({ error: 'A resposta está vazia' });
  try {
    const folder = await saveReplyDraft(email, body);
    db.prepare(`UPDATE emails SET reply_draft = ?, draft_saved_at = datetime('now') WHERE id = ?`).run(body, email.id);
    res.json({ ok: true, folder });
  } catch (e) {
    res.status(500).json({ error: `Não consegui salvar no Gmail: ${e.message}` });
  }
});

// ---- Estudos ----------------------------------------------------------------------
const studyOut = (r) => r && ({ ...r, content: parseJSON(r.content, {}) });
async function newStudy() {
  const ex = await generateStudy();
  const r = db.prepare(`INSERT INTO study (day, topic, content) VALUES (date('now', 'localtime'), ?, ?) RETURNING *`).get(ex.topic, JSON.stringify(ex));
  return studyOut(r);
}

app.get('/api/study', (_req, res) => res.json(db.prepare('SELECT * FROM study ORDER BY id DESC LIMIT 60').all().map(studyOut)));
app.get('/api/study/today', async (_req, res) => {
  const today = db.prepare(`SELECT * FROM study WHERE day = date('now', 'localtime') ORDER BY id DESC LIMIT 1`).get();
  if (today) return res.json(studyOut(today));
  try { res.json(await newStudy()); } catch (e) { res.status(500).json({ error: `Não consegui criar o exercício: ${e.message}` }); }
});
app.post('/api/study/new', async (_req, res) => {
  try { res.json(await newStudy()); } catch (e) { res.status(500).json({ error: `Não consegui criar o exercício: ${e.message}` }); }
});
app.post('/api/study/:id/done', (req, res) => {
  db.prepare(`UPDATE study SET done_at = CASE WHEN done_at IS NULL THEN datetime('now') END WHERE id = ?`).run(req.params.id);
  res.json(studyOut(db.prepare('SELECT * FROM study WHERE id = ?').get(req.params.id)));
});

// ---- E-mails -------------------------------------------------------------
app.get('/api/emails', (req, res) => {
  const { category, status, q } = req.query;
  const where = ['classified = 1'];
  const params = [];
  if (category) {
    const list = String(category).split(',');
    where.push(`category IN (${list.map(() => '?').join(',')})`); params.push(...list);
  }
  if (status) { where.push('status = ?'); params.push(String(status)); }
  if (q) { where.push('(subject LIKE ? OR from_name LIKE ? OR from_addr LIKE ?)'); const like = `%${q}%`; params.push(like, like, like); }
  const rows = db.prepare(`SELECT id, from_name, from_addr, subject, date, category, summary, action, status, reply_draft, draft_saved_at, substr(body, 1, 2000) body
                           FROM emails WHERE ${where.join(' AND ')} ORDER BY date DESC LIMIT 300`).all(...params);
  res.json(rows);
});

app.patch('/api/emails/:id', (req, res) => {
  const { status, category } = req.body || {};
  if (status && !EMAIL_STATUSES.includes(status)) return res.status(400).json({ error: 'Status inválido' });
  const r = db.prepare('UPDATE emails SET status = COALESCE(?, status), category = COALESCE(?, category) WHERE id = ?')
    .run(status || null, category || null, req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'E-mail não encontrado' });
  res.json(db.prepare('SELECT id, status, category FROM emails WHERE id = ?').get(req.params.id));
});

// ---- Sincronização, histórico e perfil --------------------------------------
app.post('/api/sync', (_req, res) => {
  if (isRunning()) return res.status(409).json({ error: 'Já existe uma sincronização rodando' });
  runSync();
  res.status(202).json({ started: true });
});

app.get('/api/runs', (_req, res) => {
  res.json(db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 30').all().map((r) => ({ ...r, summary: parseJSON(r.summary, {}) })));
});

app.get('/api/profile', (_req, res) => res.json({ content: readFileSync(PROFILE, 'utf8') }));
app.put('/api/profile', (req, res) => {
  const content = String(req.body?.content || '');
  if (content.trim().length < 50) return res.status(400).json({ error: 'Perfil muito curto' });
  writeFileSync(PROFILE, content);
  res.json({ ok: true });
});

// ---- Agendamento ----------------------------------------------------------
const interval = Number(process.env.SYNC_INTERVAL_MIN ?? 120);
if (interval > 0) {
  const start = Number(process.env.SYNC_HOUR_START ?? 7);
  const end = Number(process.env.SYNC_HOUR_END ?? 22);
  const tick = () => {
    const h = new Date().getHours();
    if (h >= start && h <= end && !isRunning()) runSync();
  };
  setInterval(tick, interval * 60_000);
  setTimeout(tick, 5_000);
}

const port = Number(process.env.PORT || 4321);
app.listen(port, '127.0.0.1', () => {
  console.log(`Painel do Jobpilot: http://localhost:${port}`);
  console.log(interval > 0 ? `Sincronizando a cada ${interval} min` : 'Agendamento desligado');
});
