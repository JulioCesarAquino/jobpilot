import { readFileSync } from 'node:fs';
import { db, urlKey, addEvent, parseJSON, PROFILE_PATH } from './db.js';
import { askClaude } from './claude.js';

const CATEGORIES = ['recrutador', 'entrevista', 'alerta_vaga', 'candidatura', 'rejeicao', 'promocao', 'golpe', 'outro'];
const profile = () => readFileSync(PROFILE_PATH, 'utf8');

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

// ---------------------------------------------------------------------------
// 1. Classificar e-mails
// ---------------------------------------------------------------------------
const classifySchema = {
  type: 'object',
  properties: {
    emails: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          category: { type: 'string', enum: CATEGORIES },
          summary: { type: 'string', description: 'Uma frase curta em português dizendo do que se trata' },
          action: { type: 'string', description: 'Próximo passo sugerido para o candidato, ou vazio' },
        },
        required: ['id', 'category', 'summary', 'action'],
      },
    },
  },
  required: ['emails'],
};

export async function classifyEmails(log) {
  const rows = db.prepare('SELECT id, from_name, from_addr, subject, body FROM emails WHERE classified = 0 ORDER BY date').all();
  if (!rows.length) return 0;
  const update = db.prepare('UPDATE emails SET category = ?, summary = ?, action = ?, classified = 1 WHERE id = ?');
  let done = 0;

  for (const batch of chunk(rows, 12)) {
    const items = batch.map((e) =>
      `### E-MAIL id=${e.id}\nDe: ${e.from_name} <${e.from_addr}>\nAssunto: ${e.subject}\n${(e.body || '').slice(0, 1500)}`,
    ).join('\n\n');

    const prompt = `Você organiza a caixa de entrada de um desenvolvedor que está procurando emprego.
Classifique cada e-mail em UMA categoria:
- recrutador: pessoa ou empresa entrando em contato direto sobre uma vaga/processo (convite, pedido de currículo, conversa).
- entrevista: convite, agendamento ou confirmação de entrevista, teste técnico ou desafio.
- alerta_vaga: alerta automático com lista de vagas (LinkedIn, Gupy, Indeed, Glassdoor, Programathor etc.).
- candidatura: confirmação automática de que uma candidatura foi recebida, ou atualização de etapa.
- rejeicao: retorno negativo de processo seletivo.
- promocao: marketing, newsletter, compras, cursos, propaganda.
- golpe: SOMENTE oferta de emprego ou renda suspeita (pede dinheiro/taxa, renda extra fácil, contato só por WhatsApp desconhecido, recrutador falso).
  E-mails de bancos, lojas ou serviços, mesmo estranhos, NÃO são golpe aqui: use outro.
- outro: qualquer outra coisa (pessoal, contas, notificações de sistemas).
No campo action, sugira o próximo passo quando houver (ex.: "Responder confirmando horário"). Para promocao/outro deixe vazio.

${items}`;
    try {
      const res = await askClaude(prompt, classifySchema);
      const byId = new Map(res.emails.map((r) => [r.id, r]));
      for (const e of batch) {
        const r = byId.get(e.id);
        if (!r) continue;
        update.run(r.category, r.summary, r.action || null, e.id);
        done++;
      }
    } catch (err) {
      log(`Falha ao classificar lote de e-mails: ${err.message}`);
    }
  }
  return done;
}

// ---------------------------------------------------------------------------
// 2. Extrair vagas dos alertas
// ---------------------------------------------------------------------------
const extractSchema = {
  type: 'object',
  properties: {
    jobs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          company: { type: 'string' },
          location: { type: 'string' },
          workplace: { type: 'string', enum: ['remoto', 'hibrido', 'presencial', 'desconhecido'] },
          link_index: { type: 'integer', description: 'Número [n] do link que abre essa vaga, ou -1 se não houver' },
          salary: { type: 'string', description: 'Salário se informado, senão vazio' },
        },
        required: ['title', 'company', 'location', 'workplace', 'link_index', 'salary'],
      },
    },
  },
  required: ['jobs'],
};

function detectSource(addr, url = '') {
  const s = `${addr} ${url}`.toLowerCase();
  for (const name of ['linkedin', 'gupy', 'indeed', 'glassdoor', 'programathor', 'catho', 'infojobs', 'vagas.com', 'remotar', 'geekhunter']) {
    if (s.includes(name)) return name.replace('.com', '');
  }
  return 'outro';
}

export async function extractJobs(log) {
  const rows = db.prepare(`SELECT id, from_addr, subject, body, links FROM emails
                           WHERE category = 'alerta_vaga' AND extracted = 0`).all();
  if (!rows.length) return 0;
  const insert = db.prepare(`INSERT INTO jobs (url_key, url, title, company, location, workplace, source, salary, email_id)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(url_key) DO NOTHING`);
  const markDone = db.prepare('UPDATE emails SET extracted = 1 WHERE id = ?');
  let added = 0;

  for (const e of rows) {
    const links = parseJSON(e.links);
    const linkList = links.map((l, i) => `[${i}] ${l.text || '(sem texto)'} -> ${l.url.slice(0, 200)}`).join('\n');
    const prompt = `Este é um e-mail de alerta de vagas. Liste TODAS as vagas de emprego que aparecem nele.
Para cada vaga, indique o número do link [n] que abre a vaga (geralmente o link cujo texto é o título da vaga).
Não invente vagas nem dados: use só o que está no e-mail.

Assunto: ${e.subject}
De: ${e.from_addr}

TEXTO:
${(e.body || '').slice(0, 6000)}

LINKS:
${linkList}`;
    try {
      const res = await askClaude(prompt, extractSchema);
      for (const j of res.jobs) {
        const url = links[j.link_index]?.url || null;
        const r = insert.run(
          urlKey(url, j.title, j.company), url, j.title, j.company || null, j.location || null,
          j.workplace, detectSource(e.from_addr, url), j.salary || null, e.id,
        );
        if (r.changes) added++;
      }
      markDone.run(e.id);
    } catch (err) {
      log(`Falha ao extrair vagas do e-mail ${e.id}: ${err.message}`);
    }
  }
  return added;
}

// ---------------------------------------------------------------------------
// 3. Dar nota às vagas
// ---------------------------------------------------------------------------
const scoreSchema = {
  type: 'object',
  properties: {
    jobs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          score: { type: 'integer', minimum: 0, maximum: 100 },
          verdict: { type: 'string', enum: ['aplicar', 'talvez', 'descartar'] },
          reasons: { type: 'array', items: { type: 'string' }, description: 'Até 3 motivos curtos em português' },
          red_flags: { type: 'array', items: { type: 'string' }, description: 'Alertas: inglês fluente, júnior, fora do DF presencial, golpe, salário baixo...' },
        },
        required: ['id', 'score', 'verdict', 'reasons', 'red_flags'],
      },
    },
  },
  required: ['jobs'],
};

export async function scoreJobs(log) {
  const rows = db.prepare(`SELECT j.id, j.title, j.company, j.location, j.workplace, j.salary, j.description, j.source
                           FROM jobs j WHERE j.score IS NULL ORDER BY j.id`).all();
  if (!rows.length) return 0;
  const update = db.prepare(`UPDATE jobs SET score = ?, verdict = ?, reasons = ?, red_flags = ?, updated_at = datetime('now')
                             WHERE id = ?`);
  const perfil = profile();
  let done = 0;

  for (const batch of chunk(rows, 15)) {
    const items = batch.map((j) => `- id=${j.id} | ${j.title} | empresa: ${j.company || '?'} | local: ${j.location || '?'} | modelo: ${j.workplace} | salário: ${j.salary || 'não informado'} | fonte: ${j.source}${j.description ? `\n  descrição: ${j.description.slice(0, 1200)}` : ''}`).join('\n');
    const prompt = `Você é um recrutador técnico ajudando este candidato a escolher onde se candidatar.

PERFIL DO CANDIDATO:
${perfil}

Dê uma nota de 0 a 100 para o quanto cada vaga combina com o perfil (stack, senioridade, localização/modelo, salário, idioma).
- 80-100: combina muito, vale aplicar logo.
- 60-79: combina em parte, vale olhar.
- abaixo de 60: não combina.
Presencial ou híbrido fora do Distrito Federal vale no máximo 30. Exigência de inglês fluente vale no máximo 35.
Quando faltar informação (ex.: só o título), avalie pelo título e diga isso nos motivos.
Em red_flags coloque SÓ problemas concretos que você viu na vaga: inglês fluente exigido, vaga júnior/estágio, presencial ou híbrido fora do DF,
salário abaixo da faixa, stack muito diferente, sinais de golpe. Informação que falta (salário, idioma, senioridade não informados) NÃO é red flag.
Os motivos devem ser curtos (até 12 palavras cada).

VAGAS:
${items}`;
    try {
      const res = await askClaude(prompt, scoreSchema);
      for (const r of res.jobs) {
        if (!batch.some((j) => j.id === r.id)) continue;
        update.run(r.score, r.verdict, JSON.stringify(r.reasons), JSON.stringify(r.red_flags), r.id);
        addEvent(r.id, 'triagem', `Nota ${r.score} (${r.verdict})`);
        done++;
      }
    } catch (err) {
      log(`Falha ao avaliar lote de vagas: ${err.message}`);
    }
  }
  return done;
}
