// Preenchimento assistido de formulários de candidatura.
// Abre o Chrome numa janela visível, com um perfil próprio (você faz login na Gupy uma vez e ele lembra),
// preenche os campos que reconhece e anexa o currículo. NUNCA clica em botões: quem avança as etapas e
// envia a candidatura é você. Quando uma etapa nova aparece, ele preenche os campos novos.
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { askClaude } from './claude.js';
import { loadMaster } from './resume.js';
import { addEvent } from './db.js';

const PROFILE_DIR = resolve(dirname(resolve(process.env.DB_PATH || 'data/jobpilot.db')), 'browser-profile');
const POLL_MS = 2500;
const BLOCKED = /linkedin\.com/i; // automatizar o LinkedIn viola os termos dele e arrisca a conta

let session = null; // uma sessão por vez

export const fillerStatus = () => session && {
  jobId: session.jobId, startedAt: session.startedAt, filled: session.filled, skipped: session.skipped, log: session.log.slice(-15),
};

function chromePath() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try { return execFileSync('which', [bin], { encoding: 'utf8' }).trim(); } catch { /* próximo */ }
  }
  throw new Error('Não achei o Google Chrome/Chromium (defina CHROME_BIN no .env)');
}

/** Coleta, dentro da página, os campos visíveis ainda vazios. Marca cada um com data-jp-key. */
function collectFields() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const labelOf = (el) => {
    const parts = [];
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) parts.push(l.innerText);
    }
    const wrap = el.closest('label');
    if (wrap) parts.push(wrap.innerText);
    for (const attr of ['aria-label', 'placeholder', 'name', 'title']) if (el.getAttribute(attr)) parts.push(el.getAttribute(attr));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) lb.split(' ').forEach((id) => { const n = document.getElementById(id); if (n) parts.push(n.innerText); });
    if (!parts.length) {
      // Texto mais próximo acima do campo (formulários que não usam <label>).
      let p = el.parentElement;
      for (let i = 0; i < 3 && p && !parts.length; i++, p = p.parentElement) {
        const t = (p.innerText || '').trim();
        if (t && t.length < 200) parts.push(t);
      }
    }
    return [...new Set(parts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean))].join(' | ').slice(0, 300);
  };

  const out = [];
  let n = 0;
  const radios = new Map();
  for (const el of document.querySelectorAll('input, textarea, select')) {
    const type = (el.getAttribute('type') || el.tagName).toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'password', 'checkbox', 'search'].includes(type)) continue;
    if (el.disabled || el.readOnly) continue;
    if (type !== 'file' && !visible(el)) continue;
    if (/captcha|recaptcha|hcaptcha/i.test(`${el.name} ${el.id} ${el.className}`)) continue;

    if (type === 'radio') {
      const group = el.name || el.id;
      if (!radios.has(group)) radios.set(group, { label: '', options: [], checked: false });
      const g = radios.get(group);
      const key = el.getAttribute('data-jp-key') || `jp${Date.now().toString(36)}${n++}`;
      el.setAttribute('data-jp-key', key);
      g.options.push({ key, text: labelOf(el) });
      g.checked ||= el.checked;
      if (!g.label) g.label = (el.closest('fieldset')?.querySelector('legend')?.innerText || '').trim();
      continue;
    }
    if (type === 'file') {
      if (el.files && el.files.length) continue;
    } else if (el.tagName === 'SELECT') {
      if (el.selectedIndex > 0 && el.value) continue;
    } else if (el.value) continue;

    const key = el.getAttribute('data-jp-key') || `jp${Date.now().toString(36)}${n++}`;
    el.setAttribute('data-jp-key', key);
    out.push({
      key, type, label: labelOf(el), required: el.required,
      options: el.tagName === 'SELECT' ? [...el.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 60) : undefined,
      accept: el.getAttribute('accept') || undefined,
    });
  }
  for (const [name, g] of radios) {
    if (g.checked) continue;
    out.push({ key: `radio:${name}`, type: 'radio', label: g.label || name, options: g.options.map((o) => o.text), optionKeys: g.options.map((o) => o.key) });
  }
  return out;
}

const fillSchema = {
  type: 'object',
  properties: {
    fills: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string', description: 'Valor a preencher. Para select/radio, o texto exato de uma das opções. Vazio se não souber.' },
        },
        required: ['key', 'value'],
      },
    },
  },
  required: ['fills'],
};

async function decideValues(fields, ctx) {
  const prompt = `Você preenche formulários de candidatura em nome do candidato. Para cada campo, devolva o valor a preencher.
REGRAS:
- Use SOMENTE os dados abaixo. Se o dado não estiver aqui (CPF, RG, data de nascimento, endereço completo, nome da mãe,
  dados bancários, senha), devolva value vazio. Nunca invente.
- Para select e radio, devolva exatamente o texto de uma das opções listadas, ou vazio.
- Para perguntas abertas, use as respostas do kit; adapte o tamanho ao campo.
- Telefone no formato (61) 99999-9999 quando o campo for de telefone brasileiro.
- Campos de arquivo (type=file): ignore, devolva vazio.

DADOS DO CANDIDATO:
${ctx}

CAMPOS:
${JSON.stringify(fields.filter((f) => f.type !== 'file').map(({ key, type, label, required, options }) => ({ key, type, label, required, options })), null, 1)}`;
  const res = await askClaude(prompt, fillSchema, { model: process.env.CLAUDE_MODEL || 'haiku' });
  return new Map(res.fills.filter((f) => f.value && f.value.trim()).map((f) => [f.key, f.value.trim()]));
}

async function fillFrame(frame, s) {
  let fields;
  try { fields = await frame.evaluate(collectFields); } catch { return; }
  fields = fields.filter((f) => !s.seen.has(f.key));
  if (!fields.length) return;
  fields.forEach((f) => s.seen.add(f.key));

  // Currículo: qualquer campo de arquivo que aceite PDF.
  for (const f of fields.filter((x) => x.type === 'file')) {
    if (f.accept && !/pdf|application\/\*|\*/i.test(f.accept)) continue;
    try {
      await frame.setInputFiles(`[data-jp-key="${f.key}"]`, s.pdf);
      s.filled++;
      s.log.push(`📎 Currículo anexado (${f.label || 'campo de arquivo'})`);
    } catch { /* campo sumiu */ }
  }

  const rest = fields.filter((x) => x.type !== 'file');
  if (!rest.length) return;
  let values;
  try { values = await decideValues(rest, s.ctx); } catch (e) {
    s.log.push(`⚠ Não consegui decidir os valores: ${e.message}`);
    return;
  }
  for (const f of rest) {
    const v = values.get(f.key);
    if (!v) { s.skipped++; continue; }
    try {
      if (f.type === 'radio') {
        const i = f.options.findIndex((o) => o.toLowerCase() === v.toLowerCase());
        if (i < 0) { s.skipped++; continue; }
        await frame.check(`[data-jp-key="${f.optionKeys[i]}"]`, { force: true });
      } else if (f.type === 'select') {
        await frame.selectOption(`[data-jp-key="${f.key}"]`, { label: v }).catch(() => frame.selectOption(`[data-jp-key="${f.key}"]`, v));
      } else {
        await frame.fill(`[data-jp-key="${f.key}"]`, v);
      }
      s.filled++;
      s.log.push(`✓ ${f.label.slice(0, 60) || f.key}: ${v.slice(0, 50)}${v.length > 50 ? '…' : ''}`);
    } catch {
      s.skipped++;
    }
  }
}

export async function startAssistedApply({ job, kit, pdf }) {
  if (session) throw new Error('Já existe um preenchimento em andamento. Feche a janela do navegador dele primeiro.');
  if (!/^https?:\/\//i.test(job.url || '')) throw new Error('Esta vaga não tem link.');
  if (BLOCKED.test(job.url)) throw new Error('No LinkedIn o preenchimento automático não é usado (arrisca bloquear sua conta). Use o kit e o PDF e envie pelo Easy Apply.');

  const m = loadMaster();
  const ctx = JSON.stringify({
    nome_completo: m.name.replace(/\b(\p{L})(\p{L}*)/gu, (_, a, b) => a + b.toLowerCase()),
    contato: m.contact, disponibilidade: m.availability, cargo_atual: m.experience[0]?.title, empresa_atual: m.experience[0]?.company,
    formacao: m.education.replace(/<[^>]+>/g, ''), idiomas: (m.languages || '').replace(/<[^>]+>/g, ''),
    competencias: m.skills.flatMap((g) => g.items), kit,
  }, null, 1);

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: chromePath(), headless: process.env.FILLER_HEADLESS === '1', viewport: null, args: ['--start-maximized'],
  });
  const page = context.pages()[0] || await context.newPage();
  session = { jobId: job.id, startedAt: new Date().toISOString(), filled: 0, skipped: 0, log: [], seen: new Set(), ctx, pdf, context };
  const s = session;
  s.log.push('Navegador aberto. Se a página pedir login, entre na sua conta: depois disso eu continuo preenchendo.');
  addEvent(job.id, 'preenchimento', 'Preenchimento assistido iniciado');

  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const p of context.pages()) for (const frame of p.frames()) await fillFrame(frame, s);
    } finally { busy = false; }
  }, POLL_MS);

  context.on('close', () => {
    clearInterval(timer);
    addEvent(job.id, 'preenchimento', `Navegador fechado: ${s.filled} campos preenchidos, ${s.skipped} deixados para você`);
    session = null;
  });

  await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {
    s.log.push('⚠ A página demorou para abrir; continuo tentando quando ela carregar.');
  });
  return fillerStatus();
}

export async function stopAssistedApply() {
  if (session) await session.context.close().catch(() => {});
}
