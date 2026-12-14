import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { askClaude } from './claude.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RESUME_PATH = join(ROOT, 'resume.json');
const OUT_DIR = resolve(dirname(resolve(process.env.DB_PATH || 'data/jobpilot.db')), 'resumes');
const MODEL = process.env.RESUME_MODEL || 'sonnet';

/** Currículo-mestre: fica fora do git. Sem ele, usa o exemplo (só para demonstração). */
export function loadMaster() {
  const file = existsSync(RESUME_PATH) ? RESUME_PATH : join(ROOT, 'resume.example.json');
  return JSON.parse(readFileSync(file, 'utf8'));
}

// O currículo precisa caber em uma página A4: limites do que o Claude pode escolher.
const MAX_BULLETS_CURRENT = 4;
const MAX_BULLETS_OTHER = 2;
const MAX_PROJECTS = 3;
// A partir desta posição, as experiências (as mais antigas) saem em uma linha só, sem itens.
const COMPACT_FROM = 2;

const strip = (s) => String(s || '').replace(/<[^>]+>/g, '');

// ---------------------------------------------------------------------------
// 1. Claude escolhe e ordena o que já existe no currículo-mestre
// ---------------------------------------------------------------------------
const schema = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'Formato "Cargo · tec · tec · tec": o cargo e no máximo 4 tecnologias que estão nas competências. Até 75 caracteres.' },
    summary: { type: 'string', description: '2 a 3 frases curtas (até 300 caracteres), em primeira pessoa implícita, usando SÓ fatos do currículo-mestre.' },
    experience: {
      type: 'array',
      description: 'Uma entrada por experiência do mestre, na mesma ordem cronológica.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          bullet_ids: { type: 'array', items: { type: 'string' }, description: `IDs dos itens a mostrar, do mais relevante para a vaga ao menos relevante. Experiência atual: até ${MAX_BULLETS_CURRENT}. As demais: até ${MAX_BULLETS_OTHER}.` },
        },
        required: ['id', 'bullet_ids'],
      },
    },
    project_ids: { type: 'array', items: { type: 'string' }, description: `De 2 a ${MAX_PROJECTS} projetos, do mais relevante ao menos.` },
    skills: {
      type: 'array',
      items: {
        type: 'object',
        properties: { group: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } },
        required: ['group', 'items'],
      },
      description: 'Mesmos grupos e itens do mestre (copiados exatamente), reordenados por relevância. Pode omitir itens irrelevantes.',
    },
    highlights: { type: 'array', items: { type: 'string' }, description: 'O que foi destacado e por quê (2 a 4 frases curtas).' },
    gaps: { type: 'array', items: { type: 'string' }, description: 'Requisitos da vaga que o candidato NÃO tem ou não comprovou no currículo, para ele se preparar.' },
  },
  required: ['headline', 'summary', 'experience', 'project_ids', 'skills', 'highlights', 'gaps'],
};

/** Garante que o título caiba numa linha: cargo + até 4 tecnologias. */
function shortHeadline(h) {
  const parts = String(h || '').split('·').map((x) => x.trim()).filter(Boolean);
  while (parts.length > 2 && parts.join(' · ').length > 80) parts.pop();
  return parts.slice(0, 5).join(' · ');
}

/** Resumo de no máximo ~360 caracteres: corta em frases inteiras. */
function shortSummary(text, max = 360) {
  // Fim de frase = pontuação seguida de espaço e maiúscula (não corta "Node.js" nem "5.8").
  const sentences = String(text).match(/[\s\S]*?[.!?](?=\s+[A-ZÀ-Ú]|\s*$)\s*/g) || [text];
  let out = '';
  for (const s of sentences) {
    if (out && (out + s).length > max) break;
    out += s;
  }
  return out.trim();
}

/** Mantém só o que existe no mestre: o Claude não consegue inventar item, projeto ou competência. */
function validate(master, t) {
  const expOut = master.experience.map((exp, idx) => {
    const pick = t.experience.find((e) => e.id === exp.id);
    const known = new Map(exp.bullets.map((b) => [b.id, b]));
    let bullets = (pick?.bullet_ids || []).filter((id, i, a) => known.has(id) && a.indexOf(id) === i).map((id) => known.get(id));
    if (!bullets.length) bullets = exp.bullets;
    return { ...exp, bullets: bullets.slice(0, idx === 0 ? MAX_BULLETS_CURRENT : MAX_BULLETS_OTHER) };
  });

  const projects = new Map(master.projects.map((p) => [p.id, p]));
  let projOut = t.project_ids.filter((id, i, a) => projects.has(id) && a.indexOf(id) === i).map((id) => projects.get(id)).slice(0, MAX_PROJECTS);
  if (projOut.length < 2) projOut = master.projects.slice(0, MAX_PROJECTS);

  const skillsOut = master.skills.map((g) => {
    const pick = t.skills.find((s) => s.group === g.group);
    const ordered = (pick?.items || []).filter((it, i, a) => g.items.includes(it) && a.indexOf(it) === i);
    return { group: g.group, items: ordered.length ? ordered : g.items };
  });

  return {
    ...master,
    headline: shortHeadline(t.headline) || master.headline,
    summary: shortSummary(t.summary?.trim() || master.summary),
    experience: expOut,
    projects: projOut,
    skills: skillsOut,
    highlights: t.highlights || [],
    gaps: t.gaps || [],
  };
}

export async function tailorResume(job) {
  const master = loadMaster();
  const prompt = `Você monta currículos sob medida. Adapte o currículo-mestre do candidato para a vaga abaixo.

REGRAS (obrigatórias):
- NUNCA invente experiência, tecnologia, número, cargo, empresa ou resultado. Use apenas o que está no currículo-mestre.
- Você só pode ESCOLHER e REORDENAR os itens existentes (pelos IDs) e reescrever o título e o resumo.
- No resumo, use somente os "facts", o "summary" e os itens do mestre. Pode trocar a ordem e a ênfase, nunca acrescentar fatos.
- O currículo precisa caber em UMA página A4: seja objetivo. Escolha só os itens que mais conversam com a vaga, do mais relevante ao menos.
- Experiência atual: até ${MAX_BULLETS_CURRENT} itens. Segunda experiência: até ${MAX_BULLETS_OTHER}. As mais antigas saem numa linha só, com o primeiro item escolhido. Projetos: de 2 a ${MAX_PROJECTS}. Resumo: 2 a 3 frases curtas (até 300 caracteres).
- No PDF, cada item aparece pela versão curta ("short") quando ela existe; o texto completo serve só para você entender o item.
- Nas competências, deixe de fora o que não tem relação com a vaga.
- Mantenha todas as experiências (são a trajetória dele), mesmo as antigas com um item só.
- Escreva em português do Brasil, tom profissional e direto.
- Em "gaps", seja honesto: liste o que a vaga pede e o candidato não demonstra, para ele estudar antes da entrevista.

VAGA:
Título: ${job.title}
Empresa: ${job.company || 'não informada'}
Local/modelo: ${[job.location, job.workplace].filter(Boolean).join(' · ') || 'não informado'}
Descrição:
${job.description || '(sem descrição: adapte pelo título)'}

CURRÍCULO-MESTRE (JSON):
${JSON.stringify(master, null, 1)}`;

  const tailored = await askClaude(prompt, schema, { model: MODEL });
  return validate(master, tailored);
}

// ---------------------------------------------------------------------------
// 2. HTML no mesmo visual do currículo principal e PDF pelo Chrome headless
// ---------------------------------------------------------------------------
// Os textos do mestre têm <b> de propósito; o resto vem escapado.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rich = (s) => esc(s).replace(/&lt;(\/?)b&gt;/g, '<$1b>');

/** Níveis de compactação, do mais folgado ao mais apertado, para caber em uma página. */
const DENSITY = [
  '',
  'body{line-height:1.36} h2{margin:9px 0 4px} .job{margin-bottom:6px} li{margin-bottom:1.5px}',
  '@page{margin:11mm 13mm} body{font-size:10pt;line-height:1.32} header{padding-bottom:5px;margin-bottom:6px} h2{margin:7px 0 3px} .job{margin-bottom:5px} li{margin-bottom:1px}',
]

export function renderHtml(r, density = 0) {
  const job = (e) => `
<div class="job">
  <div class="job-head">
    <div><span class="job-title">${esc(e.title)}</span> <span class="job-org">— ${esc(e.company)}</span></div>
    <div class="job-date">${esc(e.period)}</div>
  </div>
  ${e.context ? `<div class="job-ctx">${esc(e.context)}</div>` : ''}
  <ul>${e.bullets.map((b) => `<li>${rich(b.short || b.text)}</li>`).join('')}</ul>
</div>`;
  // Experiências antigas: cargo, empresa e uma frase, numa linha só.
  const compact = (e) => `
<div class="job compact">
  <div class="job-head">
    <div><span class="job-title">${esc(e.title)}</span> <span class="job-org">— ${esc(e.company)}</span>${e.bullets[0] ? `: ${rich(e.bullets[0].short || e.bullets[0].text)}` : ''}</div>
    <div class="job-date">${esc(e.period)}</div>
  </div>
</div>`;

  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Currículo — ${esc(strip(r.name))}</title>
<style>
  @page { size: A4; margin: 14mm 15mm; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #1d2430; font-family: "Ubuntu", "Liberation Sans", "Helvetica Neue", Arial, sans-serif; font-size: 10.3pt; line-height: 1.42; }
  .page { max-width: 180mm; margin: 0 auto; }
  header { border-bottom: 2px solid #1f4e79; padding-bottom: 7px; margin-bottom: 9px; }
  h1 { font-size: 21pt; letter-spacing: .5px; margin: 0; line-height: 1.1; }
  .role { font-size: 11pt; color: #1f4e79; font-weight: 700; margin: 3px 0 5px; }
  .contact { font-size: 9pt; color: #3c4655; display: flex; flex-wrap: wrap; row-gap: 1px; }
  .contact span { white-space: nowrap; }
  .contact span + span::before { content: "·"; margin: 0 6px; color: #9aa3ae; }
  .avail { margin-top: 4px; font-size: 9.4pt; font-weight: 600; }
  h2 { font-size: 10.6pt; text-transform: uppercase; letter-spacing: .3px; color: #1f4e79; margin: 11px 0 5px; padding-bottom: 2px; border-bottom: 1px solid #d5dbe3; }
  p { margin: 0 0 4px; }
  .job { margin-bottom: 8px; break-inside: avoid-page; }
  .job-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .job-title { font-weight: 700; font-size: 10.6pt; }
  .job-org, .job-date { color: #3c4655; }
  .job-date { white-space: nowrap; font-size: 9.4pt; }
  .job-ctx { color: #4a5566; font-style: italic; margin: 1px 0 3px; }
  ul { margin: 2px 0 0; padding-left: 15px; }
  li { margin-bottom: 2.5px; }
  li::marker { color: #1f4e79; }
  .skills { display: grid; grid-template-columns: 30mm 1fr; gap: 2px 8px; margin: 0; }
  .skills dt { font-weight: 700; }
  .skills dd { margin: 0; }
  .proj { margin-bottom: 4px; }
  .tech { color: #4a5566; font-size: 9.4pt; }
  .job.compact { margin-bottom: 3px; }
  .job.compact .job-title { font-size: inherit; }
  ${DENSITY[density] || ''}
</style></head>
<body><div class="page">
<header>
  <h1>${esc(r.name)}</h1>
  <div class="role">${esc(r.headline)}</div>
  <div class="contact">${r.contact.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
  ${r.availability ? `<div class="avail">${esc(r.availability)}</div>` : ''}
</header>
<h2>Resumo</h2>
<p>${esc(r.summary)}</p>
<h2>Experiência profissional</h2>
${r.experience.map((e, i) => (i >= COMPACT_FROM ? compact(e) : job(e))).join('')}
<h2>Projetos próprios</h2>
${r.projects.map((p) => `<div class="proj"><b>${esc(p.name)}</b>${p.url ? ` — ${esc(p.url)}` : ''} — ${esc(p.text)} <span class="tech">${esc(p.tech)}</span></div>`).join('')}
<h2>Competências técnicas</h2>
<dl class="skills">${r.skills.map((g) => `<dt>${esc(g.group)}</dt><dd>${esc(g.items.join(', '))}</dd>`).join('')}</dl>
<h2>Formação</h2>
<p>${rich(r.education)}</p>
${r.languages ? `<h2>Idiomas</h2><p>${rich(r.languages)}</p>` : ''}
</div></body></html>`;
}

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try { return execFileSync('which', [bin], { encoding: 'utf8' }).trim(); } catch { /* próximo */ }
  }
  throw new Error('Não achei o Google Chrome/Chromium para gerar o PDF (defina CHROME_BIN no .env)');
}

function htmlToPdf(html, pdfPath) {
  const work = join(tmpdir(), `jobpilot-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const htmlPath = join(work, 'cv.html');
  writeFileSync(htmlPath, html);
  return new Promise((ok, fail) => {
    const child = spawn(findChrome(), [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--no-pdf-header-footer',
      `--user-data-dir=${join(work, 'profile')}`, `--print-to-pdf=${pdfPath}`, `file://${htmlPath}`,
    ], { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('error', fail);
    child.on('close', () => {
      clearTimeout(timer);
      rmSync(work, { recursive: true, force: true });
      existsSync(pdfPath) ? ok(pdfPath) : fail(new Error('O Chrome não gerou o PDF'));
    });
  });
}

export function resumePdfPath(jobId) {
  return join(OUT_DIR, `curriculo-vaga-${jobId}.pdf`);
}

const pageCount = (pdf) => (readFileSync(pdf).toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;

/** Tira o item menos relevante, nesta ordem: 3º projeto, 4º item da experiência atual, itens extras da 2ª, 2º projeto, 3º item da atual. */
function trimOne(r) {
  const bullets = (idx, keep) => r.experience[idx]?.bullets.length > keep && {
    ...r, experience: r.experience.map((e, i) => (i === idx ? { ...e, bullets: e.bullets.slice(0, -1) } : e)),
  };
  const projects = (keep) => r.projects.length > keep && { ...r, projects: r.projects.slice(0, -1) };
  return projects(2) || bullets(0, 3) || bullets(1, 1) || projects(1) || bullets(0, 2) || null;
}

/** Gera o PDF em uma página: primeiro compacta o layout, depois corta os itens menos relevantes. */
export async function buildResumePdf(jobId, tailored) {
  mkdirSync(OUT_DIR, { recursive: true });
  const pdf = resumePdfPath(jobId);
  let r = tailored;
  for (let density = 0; ; density = Math.min(density + 1, DENSITY.length - 1)) {
    rmSync(pdf, { force: true });
    await htmlToPdf(renderHtml(r, density), pdf);
    if (pageCount(pdf) <= 1) return pdf;
    if (density === DENSITY.length - 1) {
      r = trimOne(r);
      if (!r) return pdf;
    }
  }
}
