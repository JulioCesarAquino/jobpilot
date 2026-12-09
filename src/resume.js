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

const strip = (s) => String(s || '').replace(/<[^>]+>/g, '');

// ---------------------------------------------------------------------------
// 1. Claude escolhe e ordena o que já existe no currículo-mestre
// ---------------------------------------------------------------------------
const schema = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'Formato "Cargo · tec · tec · tec": o cargo e no máximo 4 tecnologias que estão nas competências. Até 75 caracteres.' },
    summary: { type: 'string', description: '3 a 4 frases, em primeira pessoa implícita, usando SÓ fatos do currículo-mestre.' },
    experience: {
      type: 'array',
      description: 'Uma entrada por experiência do mestre, na mesma ordem cronológica.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          bullet_ids: { type: 'array', items: { type: 'string' }, description: 'IDs dos itens a mostrar, do mais relevante para a vaga ao menos relevante.' },
        },
        required: ['id', 'bullet_ids'],
      },
    },
    project_ids: { type: 'array', items: { type: 'string' }, description: 'De 2 a 4 projetos, do mais relevante ao menos.' },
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

/** Mantém só o que existe no mestre: o Claude não consegue inventar item, projeto ou competência. */
function validate(master, t) {
  const expOut = master.experience.map((exp) => {
    const pick = t.experience.find((e) => e.id === exp.id);
    const known = new Map(exp.bullets.map((b) => [b.id, b]));
    let bullets = (pick?.bullet_ids || []).filter((id, i, a) => known.has(id) && a.indexOf(id) === i).map((id) => known.get(id));
    if (!bullets.length) bullets = exp.bullets;
    return { ...exp, bullets };
  });

  const projects = new Map(master.projects.map((p) => [p.id, p]));
  let projOut = t.project_ids.filter((id, i, a) => projects.has(id) && a.indexOf(id) === i).map((id) => projects.get(id)).slice(0, 4);
  if (projOut.length < 2) projOut = master.projects.slice(0, 4);

  const skillsOut = master.skills.map((g) => {
    const pick = t.skills.find((s) => s.group === g.group);
    const ordered = (pick?.items || []).filter((it, i, a) => g.items.includes(it) && a.indexOf(it) === i);
    return { group: g.group, items: ordered.length ? ordered : g.items };
  });

  return {
    ...master,
    headline: shortHeadline(t.headline) || master.headline,
    summary: t.summary?.trim() || master.summary,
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
- Coloque primeiro o que a vaga mais pede. Itens pouco relevantes podem ficar no fim; omita um item só se ele não ajudar em nada.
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

export function renderHtml(r) {
  const job = (e) => `
<div class="job">
  <div class="job-head">
    <div><span class="job-title">${esc(e.title)}</span> <span class="job-org">— ${esc(e.company)}</span></div>
    <div class="job-date">${esc(e.period)}</div>
  </div>
  ${e.context ? `<div class="job-ctx">${esc(e.context)}</div>` : ''}
  <ul>${e.bullets.map((b) => `<li>${rich(b.text)}</li>`).join('')}</ul>
</div>`;

  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>Currículo — ${esc(strip(r.name))}</title>
<style>
  @page { size: A4; margin: 14mm 15mm; }
  * { box-sizing: border-box; }
  body { margin: 0; color: #1d2430; font-family: "Ubuntu", "Liberation Sans", "Helvetica Neue", Arial, sans-serif; font-size: 9.6pt; line-height: 1.42; }
  .page { max-width: 180mm; margin: 0 auto; }
  header { border-bottom: 2px solid #1f4e79; padding-bottom: 7px; margin-bottom: 9px; }
  h1 { font-size: 21pt; letter-spacing: .5px; margin: 0; line-height: 1.1; }
  .role { font-size: 11pt; color: #1f4e79; font-weight: 700; margin: 3px 0 5px; }
  .contact { font-size: 8.9pt; color: #3c4655; }
  .contact span + span::before { content: "·"; margin: 0 6px; color: #9aa3ae; }
  .avail { margin-top: 4px; font-size: 8.9pt; font-weight: 600; }
  h2 { font-size: 10pt; text-transform: uppercase; letter-spacing: .3px; color: #1f4e79; margin: 11px 0 5px; padding-bottom: 2px; border-bottom: 1px solid #d5dbe3; }
  p { margin: 0 0 4px; }
  .job { margin-bottom: 8px; break-inside: avoid-page; }
  .job-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .job-title { font-weight: 700; font-size: 10pt; }
  .job-org, .job-date { color: #3c4655; }
  .job-date { white-space: nowrap; font-size: 8.9pt; }
  .job-ctx { color: #4a5566; font-style: italic; margin: 1px 0 3px; }
  ul { margin: 2px 0 0; padding-left: 15px; }
  li { margin-bottom: 2.5px; }
  li::marker { color: #1f4e79; }
  .skills { display: grid; grid-template-columns: 30mm 1fr; gap: 2px 8px; margin: 0; }
  .skills dt { font-weight: 700; }
  .skills dd { margin: 0; }
  .proj { margin-bottom: 4px; }
  .tech { color: #4a5566; font-size: 8.8pt; }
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
${r.experience.map(job).join('')}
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

export async function buildResumePdf(jobId, tailored) {
  mkdirSync(OUT_DIR, { recursive: true });
  const pdf = resumePdfPath(jobId);
  rmSync(pdf, { force: true });
  await htmlToPdf(renderHtml(tailored), pdf);
  return pdf;
}
