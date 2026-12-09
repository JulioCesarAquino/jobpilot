// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erro ${res.status}`);
  return data;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isErr ? ' err' : ''}`;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 3200);
}

// SQLite guarda datas em UTC sem "Z"; normaliza para o fuso local.
const toDate = (s) => (s ? new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`) : null);
function ago(s) {
  const d = toDate(s);
  if (!d) return '—';
  const min = Math.round((Date.now() - d) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `há ${h} h`;
  const days = Math.round(h / 24);
  return days === 1 ? 'ontem' : days < 7 ? `há ${days} dias` : d.toLocaleDateString('pt-BR');
}

const place = (j) => [...new Set([j.company, j.location, WORKPLACE[j.workplace]].filter(Boolean).map((x) => x.trim()))]
  .filter((x, i, a) => !(i > 0 && /^remot/i.test(x) && a.slice(0, i).some((y) => /^remot/i.test(y)))).join(' · ');
const scoreClass = (s) => (s == null ? 'none' : s >= 80 ? 'good' : s >= 60 ? 'mid' : 'bad');
const scoreBadge = (s) => `<span class="score ${scoreClass(s)}">${s ?? '—'}</span>`;

const STATUS = {
  nova: 'Para avaliar', salva: 'Salva', aplicada: 'Aplicada', entrevista: 'Entrevista',
  proposta: 'Proposta', recusada: 'Recusada', descartada: 'Descartada',
};
const WORKPLACE = { remoto: 'Remoto', hibrido: 'Híbrido', presencial: 'Presencial', desconhecido: '' };
const CATEGORY = {
  recrutador: 'Recrutador', entrevista: 'Entrevista', alerta_vaga: 'Alerta de vaga', candidatura: 'Candidatura',
  rejeicao: 'Retorno negativo', promocao: 'Promoção', golpe: 'Suspeito', outro: 'Outros',
};

// ---------------------------------------------------------------------------
// Navegação
// ---------------------------------------------------------------------------
const VIEWS = {
  overview: { title: 'Visão geral', load: loadOverview },
  jobs: { title: 'Vagas', load: loadJobs },
  board: { title: 'Candidaturas', load: loadBoard },
  emails: { title: 'E-mails', load: loadEmails },
  study: { title: 'Estudos', load: loadStudy },
  profile: { title: 'Meu perfil', load: loadProfile },
  runs: { title: 'Execuções', load: loadRuns },
};
let current = 'overview';

function route() {
  const deep = location.hash.match(/^#vaga-(\d+)$/);
  if (deep) {
    history.replaceState(null, '', '#jobs');
    route();
    openJob(deep[1]).catch((e) => toast(e.message, true));
    return;
  }
  const v = location.hash.slice(1) || 'overview';
  current = VIEWS[v] ? v : 'overview';
  $$('.view').forEach((el) => { el.hidden = el.id !== `view-${current}`; });
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === current));
  $('#view-title').textContent = VIEWS[current].title;
  VIEWS[current].load().catch((e) => toast(e.message, true));
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------------------
// Visão geral
// ---------------------------------------------------------------------------
let stats = null;

async function refreshStats() {
  stats = await api('/stats');
  const pending = stats.byStatus.nova || 0;
  $('#nav-jobs').textContent = pending || '';
  $('#nav-emails').textContent = stats.recruiterUnread || '';
  const r = stats.lastRun;
  $('#last-run').innerHTML = stats.running
    ? 'Sincronizando…'
    : r ? `Última sincronização<br><b>${esc(ago(r.finished_at || r.started_at))}</b> ${r.ok === 0 ? '<span class="flag">· com erro</span>' : ''}` : 'Nunca sincronizado';
  setSyncing(stats.running);
  return stats;
}

async function loadOverview() {
  const s = await refreshStats();
  const inProgress = (s.byStatus.aplicada || 0) + (s.byStatus.entrevista || 0) + (s.byStatus.proposta || 0);
  $('#kpis').innerHTML = [
    { v: s.recruiterUnread, l: 'Recrutadores aguardando resposta', hot: s.recruiterUnread > 0 },
    { v: s.topPending, l: 'Vagas com nota ≥ 80 para avaliar' },
    { v: s.newToday, l: 'Vagas novas hoje' },
    { v: s.appliedWeek, l: 'Candidaturas nos últimos 7 dias' },
    { v: inProgress, l: 'Processos em andamento' },
  ].map((k) => `<div class="kpi${k.hot ? ' hot' : ''}"><div class="v">${k.v ?? 0}</div><div class="l">${k.l}</div></div>`).join('');

  // Gráfico de 14 dias
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5);
    days.push(d.toISOString().slice(0, 10));
  }
  const byDay = Object.fromEntries(s.perDay.map((r) => [r.d, r]));
  const max = Math.max(1, ...s.perDay.map((r) => r.n));
  $('#chart').innerHTML = days.map((d) => {
    const r = byDay[d] || { n: 0, top: 0 };
    const h = (r.n / max) * 100;
    const topH = r.n ? ((r.top || 0) / r.n) * 100 : 0;
    return `<div class="bar" title="${d.split('-').reverse().join('/')}: ${r.n} vagas, ${r.top || 0} com nota ≥ 80">
      <span class="n">${r.n || ''}</span>
      <div class="stack" style="height:${h}%"><div class="top" style="height:${topH}%"></div><div class="all" style="flex:1"></div></div>
      <small>${d.slice(8)}</small></div>`;
  }).join('');

  // Funil
  const funnel = [
    ['Salvas', s.byStatus.salva], ['Aplicadas', s.byStatus.aplicada], ['Entrevistas', s.byStatus.entrevista],
    ['Propostas', s.byStatus.proposta], ['Recusadas', s.byStatus.recusada],
  ];
  const fmax = Math.max(1, ...funnel.map((f) => f[1] || 0));
  $('#funnel').innerHTML = funnel.map(([l, n]) => `<div class="funnel-row"><span>${l}</span>
    <div class="track"><div class="fill" style="width:${((n || 0) / fmax) * 100}%"></div></div><b>${n || 0}</b></div>`).join('');

  // Atenção: e-mails de recrutador/entrevista não lidos
  const mails = await api('/emails?category=recrutador,entrevista&status=novo');
  $('#attention').innerHTML = mails.length
    ? mails.slice(0, 6).map((m) => `<li data-mail="${m.id}">
        <span class="tag cat-${esc(m.category)}">${esc(CATEGORY[m.category])}</span>
        <div class="grow"><div class="t">${esc(m.subject)}</div><div class="s">${esc(m.action || m.summary)}</div></div>
        <span class="s">${esc(ago(m.date))}</span></li>`).join('')
    : '<li class="empty" style="cursor:default">Nada pendente. Bom trabalho!</li>';
  $$('#attention [data-mail]').forEach((li) => li.onclick = () => { emailFilter = 'recrutador,entrevista'; location.hash = 'emails'; });

  const top = await api('/jobs?status=nova&min=60');
  $('#top-jobs').innerHTML = top.length
    ? top.slice(0, 6).map((j) => `<li data-job="${j.id}">${scoreBadge(j.score)}
        <div class="grow"><div class="t">${esc(j.title)}</div><div class="s">${esc(place(j))}</div></div>
        <span class="tag">${esc(j.source)}</span></li>`).join('')
    : '<li class="empty" style="cursor:default">Nenhuma vaga boa pendente por enquanto.</li>';
  $$('#top-jobs [data-job]').forEach((li) => li.onclick = () => openJob(li.dataset.job));
}

// ---------------------------------------------------------------------------
// Vagas
// ---------------------------------------------------------------------------
async function loadJobs() {
  const params = new URLSearchParams();
  const status = $('#f-status').value;
  if (status) params.set('status', status);
  if ($('#f-q').value) params.set('q', $('#f-q').value);
  if ($('#f-source').value) params.set('source', $('#f-source').value);
  if (+$('#f-min').value) params.set('min', $('#f-min').value);
  if ($('#f-sort').value) params.set('sort', $('#f-sort').value);
  const jobs = await api(`/jobs?${params}`);
  $('#jobs-empty').hidden = jobs.length > 0;
  $('#jobs-body').innerHTML = jobs.map((j) => `<tr data-id="${j.id}">
    <td>${scoreBadge(j.score)}</td>
    <td><div class="title">${esc(j.title)}</div><div class="sub">${esc(j.company || '')}${j.salary ? ` · ${esc(j.salary)}` : ''}${j.red_flags.length ? ` · <span class="flag">⚠ ${esc(j.red_flags[0])}</span>` : ''}</div></td>
    <td><div>${esc(j.location || '—')}</div><div class="sub">${esc(WORKPLACE[j.workplace] || '')}</div></td>
    <td><span class="tag">${esc(j.source)}</span></td>
    <td>${esc(STATUS[j.status])}</td>
    <td><div class="actions">
      ${j.status === 'nova' ? `<button class="btn btn-sm" data-act="salva">Salvar</button><button class="btn btn-sm btn-ghost" data-act="descartada">Descartar</button>` : ''}
      ${safeUrl(j.url) ? `<a class="btn btn-sm btn-ghost" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer" data-stop>Abrir ↗</a>` : ''}
    </div></td></tr>`).join('');
  refreshStats().catch(() => {});
}

$('#jobs-body').addEventListener('click', async (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  if (e.target.closest('[data-stop]')) return;
  const act = e.target.closest('[data-act]');
  if (act) {
    await setJobStatus(tr.dataset.id, act.dataset.act);
    tr.remove();
    return;
  }
  openJob(tr.dataset.id);
});

let filterTimer;
['#f-q', '#f-status', '#f-source', '#f-min', '#f-sort'].forEach((s) => $(s).addEventListener('input', () => {
  $('#f-min-v').textContent = $('#f-min').value;
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => loadJobs().catch((e) => toast(e.message, true)), 200);
}));

async function setJobStatus(id, status) {
  await api(`/jobs/${id}`, { method: 'PATCH', body: { status } });
  toast(`Vaga marcada como "${STATUS[status]}"`);
}

// ---------------------------------------------------------------------------
// Detalhe da vaga (gaveta lateral)
// ---------------------------------------------------------------------------
async function openJob(id) {
  const j = await api(`/jobs/${id}`);
  const d = $('#drawer');
  d.innerHTML = `
    <button class="btn btn-ghost close" data-close>✕</button>
    ${scoreBadge(j.score)} <span class="tag">${esc(j.source)}</span> ${j.verdict ? `<span class="tag">${esc(j.verdict)}</span>` : ''}
    <h2 class="big">${esc(j.title)}</h2>
    <div class="sub">${esc([place(j), j.salary].filter(Boolean).join(' · '))}</div>
    ${safeUrl(j.url) ? `<a class="btn btn-primary" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">Abrir vaga ↗</a>` : ''}
    <section><h3>Status</h3><div class="status-btns">
      ${Object.entries(STATUS).map(([k, l]) => `<button class="btn btn-sm${k === j.status ? ' on' : ''}" data-status="${k}">${l}</button>`).join('')}
    </div></section>
    ${j.reasons.length ? `<section><h3>Por que essa nota</h3><ul>${j.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></section>` : ''}
    ${j.red_flags.length ? `<section><h3>Alertas</h3><ul>${j.red_flags.map((r) => `<li class="flag">${esc(r)}</li>`).join('')}</ul></section>` : ''}
    <section class="cv-box"><h3>Currículo sob medida</h3>
      ${j.description
        ? `<details class="desc"><summary>Descrição da vaga salva (${j.description.length} caracteres)</summary><pre>${esc(j.description)}</pre></details>`
        : `<p class="sub">Sem a descrição completa, o currículo é adaptado só pelo título. Busque no site ou cole o texto da vaga:</p>
           <div class="row-start">${safeUrl(j.url) ? '<button class="btn btn-sm" id="fetch-desc">Buscar descrição no site</button>' : ''}</div>
           <textarea id="desc-text" placeholder="Cole aqui a descrição da vaga…"></textarea>
           <div class="row-end"><button class="btn btn-sm" id="save-desc">Salvar descrição</button></div>`}
      <div class="row-start">
        <button class="btn btn-primary" id="gen-cv"><span class="spinner"></span><span class="label">${j.resume ? 'Gerar de novo' : 'Gerar currículo para esta vaga'}</span></button>
        ${j.resume?.pdf ? `<a class="btn" href="/api/jobs/${j.id}/resume.pdf?v=${encodeURIComponent(j.resume.at || '')}" target="_blank" rel="noopener">Abrir PDF ↗</a>` : ''}
      </div>
      ${j.resume ? `
        <div class="sub" style="margin-top:8px">Gerado ${esc(ago(j.resume.at))} · <b>${esc(j.resume.headline)}</b></div>
        ${j.resume.highlights?.length ? `<h4>O que foi destacado</h4><ul>${j.resume.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
        ${j.resume.gaps?.length ? `<h4>Para estudar antes da entrevista</h4><ul>${j.resume.gaps.map((g) => `<li class="gap">${esc(g)}</li>`).join('')}</ul>` : ''}` : ''}
    </section>
    <section class="cv-box"><h3>Candidatura</h3>
      <div class="row-start">
        <button class="btn" id="gen-kit"><span class="spinner"></span><span class="label">${j.kit ? 'Gerar kit de novo' : 'Gerar kit (carta e respostas)'}</span></button>
        ${safeUrl(j.url) && !/linkedin\.com/i.test(j.url)
          ? '<button class="btn btn-primary" id="apply"><span class="spinner"></span><span class="label">Preencher no navegador</span></button>'
          : ''}
      </div>
      ${safeUrl(j.url) && /linkedin\.com/i.test(j.url) ? '<p class="sub">Vaga do LinkedIn: use o PDF e o kit e envie pelo Easy Apply. O preenchimento automático lá arrisca bloquear sua conta.</p>' : ''}
      <div id="filler-box"></div>
      ${j.kit ? `
        <h4>Apresentação curta</h4>${copyBlock(j.kit.pitch)}
        <h4>Pretensão salarial</h4>${copyBlock(j.kit.salary)}
        <h4>Carta de apresentação</h4>${copyBlock(j.kit.cover_letter)}
        ${(j.kit.answers || []).map((a) => `<h4>${esc(a.question)}</h4>${copyBlock(a.answer)}`).join('')}` : ''}
    </section>
    <section><h3>Minhas notas</h3><textarea id="job-notes" placeholder="Contato do recrutador, data da entrevista, impressões…">${esc(j.notes || '')}</textarea>
      <div class="row-end"><button class="btn btn-sm" id="save-notes">Salvar notas</button></div></section>
    ${j.email ? `<section><h3>Origem</h3><div class="sub">${esc(j.email.subject)} · ${esc(j.email.from_addr)}</div></section>` : ''}
    <section><h3>Histórico</h3><ul class="timeline">${j.events.map((ev) => `<li><b>${esc(ev.note || ev.type)}</b> · ${esc(ago(ev.created_at))}</li>`).join('')}</ul></section>`;
  d.hidden = false;
  $('#drawer-bg').hidden = false;

  $$('[data-status]', d).forEach((b) => b.onclick = async () => {
    await setJobStatus(j.id, b.dataset.status);
    openJob(j.id);
    VIEWS[current].load();
  });
  $('#save-notes', d).onclick = async () => {
    await api(`/jobs/${j.id}`, { method: 'PATCH', body: { notes: $('#job-notes').value } });
    toast('Notas salvas');
  };
  $('[data-close]', d).onclick = closeDrawer;

  const saveDescription = async (body, btn) => {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Salvando e reavaliando…';
    try {
      await api(`/jobs/${j.id}/description`, { method: 'POST', body });
      toast('Descrição salva e vaga reavaliada');
      openJob(j.id);
      VIEWS[current].load();
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
      btn.textContent = label;
    }
  };
  if ($('#fetch-desc', d)) $('#fetch-desc', d).onclick = (e) => saveDescription({ fetch: true }, e.currentTarget);
  if ($('#save-desc', d)) $('#save-desc', d).onclick = (e) => saveDescription({ description: $('#desc-text', d).value }, e.currentTarget);

  bindCopy(d);
  $('#gen-kit', d).onclick = (e) => busyAction(e.currentTarget, 'Escrevendo o kit…', async () => {
    await api(`/jobs/${j.id}/kit`, { method: 'POST' });
    toast('Kit de candidatura pronto');
    openJob(j.id);
  });
  if ($('#apply', d)) $('#apply', d).onclick = (e) => busyAction(e.currentTarget, 'Preparando currículo e kit…', async () => {
    await api(`/jobs/${j.id}/apply`, { method: 'POST' });
    toast('Navegador aberto: acompanhe na janela do Chrome');
    watchFiller(j.id);
  });
  watchFiller(j.id);

  $('#gen-cv', d).onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.classList.add('loading');
    $('.label', btn).textContent = 'Gerando (uns 30 segundos)…';
    try {
      await api(`/jobs/${j.id}/resume`, { method: 'POST' });
      toast('Currículo gerado');
      openJob(j.id);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
      btn.classList.remove('loading');
      $('.label', btn).textContent = 'Tentar de novo';
    }
  };
}
// Bloco de texto com botão "Copiar".
const copyBlock = (text) => `<div class="copy"><pre>${esc(text)}</pre><button class="btn btn-sm" data-copy>Copiar</button></div>`;
function bindCopy(root) {
  $$('[data-copy]', root).forEach((b) => b.onclick = async () => {
    await navigator.clipboard.writeText(b.previousElementSibling.textContent).catch(() => {});
    b.textContent = 'Copiado ✓';
    setTimeout(() => { b.textContent = 'Copiar'; }, 1500);
  });
}

async function busyAction(btn, label, fn) {
  const old = $('.label', btn)?.textContent;
  btn.disabled = true;
  btn.classList.add('loading');
  if ($('.label', btn)) $('.label', btn).textContent = label;
  try { await fn(); } catch (e) { toast(e.message, true); } finally {
    btn.disabled = false;
    btn.classList.remove('loading');
    if ($('.label', btn) && old) $('.label', btn).textContent = old;
  }
}

// Acompanha o preenchimento assistido enquanto a gaveta da vaga está aberta.
let fillerTimer;
async function watchFiller(jobId) {
  clearInterval(fillerTimer);
  const render = async () => {
    const box = $('#filler-box');
    if (!box || $('#drawer').hidden) { clearInterval(fillerTimer); return; }
    const st = await api('/filler').catch(() => null);
    if (!st || !st.jobId || st.jobId !== Number(jobId)) {
      box.innerHTML = st?.jobId ? `<p class="sub">Há um preenchimento aberto para outra vaga.</p>` : '';
      return;
    }
    box.innerHTML = `<div class="filler">
      <div><b>Preenchendo no navegador</b> · ${st.filled} campos preenchidos · ${st.skipped} deixados para você</div>
      <p class="sub">Confira tudo na janela do Chrome, complete o que faltou e clique você em avançar/enviar. Eu nunca envio sozinho.</p>
      <pre>${esc(st.log.join('\n'))}</pre>
      <div class="row-start"><button class="btn btn-sm" id="mark-applied">Enviei: marcar como aplicada</button><button class="btn btn-sm btn-ghost" id="stop-filler">Fechar navegador</button></div>
    </div>`;
    $('#mark-applied', box).onclick = async () => { await setJobStatus(jobId, 'aplicada'); openJob(jobId); };
    $('#stop-filler', box).onclick = async () => { await api('/filler/stop', { method: 'POST' }); render(); };
  };
  await render();
  fillerTimer = setInterval(render, 3000);
}

function closeDrawer() { $('#drawer').hidden = true; $('#drawer-bg').hidden = true; }
$('#drawer-bg').onclick = closeDrawer;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

// ---------------------------------------------------------------------------
// Kanban de candidaturas
// ---------------------------------------------------------------------------
const BOARD_COLS = ['salva', 'aplicada', 'entrevista', 'proposta', 'recusada'];

async function loadBoard() {
  const jobs = await api(`/jobs?status=${BOARD_COLS.join(',')}&sort=recentes`);
  $('#board').innerHTML = BOARD_COLS.map((col) => {
    const items = jobs.filter((j) => j.status === col);
    return `<div class="col" data-col="${col}">
      <div class="col-head">${STATUS[col]} <span class="pill">${items.length}</span></div>
      ${items.map((j) => `<div class="kcard" draggable="true" data-id="${j.id}">
        <div class="t">${esc(j.title)}</div>
        <div class="s">${esc(j.company || '')}</div>
        <div class="meta">${scoreBadge(j.score)}<span class="s">${esc(ago(j.applied_at || j.updated_at))}</span></div>
      </div>`).join('')}
    </div>`;
  }).join('');

  $$('.kcard').forEach((c) => {
    c.addEventListener('dragstart', (e) => { c.classList.add('dragging'); e.dataTransfer.setData('text/plain', c.dataset.id); });
    c.addEventListener('dragend', () => c.classList.remove('dragging'));
    c.addEventListener('click', () => openJob(c.dataset.id));
  });
  $$('.col').forEach((col) => {
    col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('over');
      const id = e.dataTransfer.getData('text/plain');
      await setJobStatus(id, col.dataset.col).catch((err) => toast(err.message, true));
      loadBoard();
    });
  });
}

// ---------------------------------------------------------------------------
// E-mails
// ---------------------------------------------------------------------------
let emailFilter = 'recrutador,entrevista';
const EMAIL_TABS = [
  ['recrutador,entrevista', 'Recrutadores e entrevistas'],
  ['candidatura,rejeicao', 'Candidaturas'],
  ['alerta_vaga', 'Alertas de vaga'],
  ['golpe', 'Suspeitos'],
  ['promocao', 'Promoções'],
  ['outro', 'Outros'],
];

async function loadEmails() {
  const counts = (await refreshStats()).byCategory;
  $('#email-chips').innerHTML = EMAIL_TABS.map(([k, l]) => {
    const n = k.split(',').reduce((a, c) => a + (counts[c] || 0), 0);
    return `<button class="chip${k === emailFilter ? ' active' : ''}" data-k="${k}">${l}<span class="pill">${n || ''}</span></button>`;
  }).join('');
  $$('#email-chips .chip').forEach((c) => c.onclick = () => { emailFilter = c.dataset.k; loadEmails(); });

  const mails = await api(`/emails?category=${emailFilter}`);
  $('#mail-empty').hidden = mails.length > 0;
  $('#mail-list').innerHTML = mails.map((m) => `<li class="mail${m.status !== 'novo' ? ' read' : ''}" data-id="${m.id}">
    <div class="mail-row">
      <span class="dot"></span>
      <span class="from" title="${esc(m.from_addr)}">${esc(m.from_name || m.from_addr)}</span>
      <span class="subj">${esc(m.subject)}<small>${esc(m.summary || '')}</small></span>
      <span class="tag cat-${esc(m.category)}">${esc(CATEGORY[m.category] || m.category)}</span>
      <span class="when">${esc(ago(m.date))}</span>
    </div>
    <div class="mail-body">
      ${m.action ? `<div class="action">👉 ${esc(m.action)}</div>` : ''}
      <pre>${esc(m.body)}</pre>
      ${['recrutador', 'entrevista', 'candidatura'].includes(m.category) ? `
        <div class="reply">
          <div class="row-start" style="margin-top:0">
            <button class="btn btn-sm" data-gen-reply><span class="spinner"></span><span class="label">${m.reply_draft ? 'Escrever de novo' : '✍ Escrever resposta'}</span></button>
            ${m.draft_saved_at ? `<span class="sub">Salvo nos rascunhos do Gmail ${esc(ago(m.draft_saved_at))}</span>` : ''}
          </div>
          <div data-reply-area ${m.reply_draft ? '' : 'hidden'}>
            <textarea data-reply-text>${esc(m.reply_draft || '')}</textarea>
            <p class="sub">Revise e troque o que estiver entre [colchetes]. O rascunho vai para o Gmail; quem envia é você.</p>
            <button class="btn btn-sm btn-primary" data-save-reply><span class="spinner"></span><span class="label">Salvar nos rascunhos do Gmail</span></button>
          </div>
        </div>` : ''}
      <div class="row-end" style="justify-content:flex-start">
        <a class="btn btn-sm" href="https://mail.google.com/mail/u/0/#search/${encodeURIComponent(`from:${m.from_addr} subject:"${m.subject}"`)}" target="_blank" rel="noopener noreferrer">Abrir no Gmail ↗</a>
        <button class="btn btn-sm" data-st="respondido">Marcar respondido</button>
        <button class="btn btn-sm btn-ghost" data-st="arquivado">Arquivar</button>
        <select class="btn-sm" data-cat title="Corrigir categoria">
          ${Object.entries(CATEGORY).map(([k, l]) => `<option value="${k}"${k === m.category ? ' selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
    </div></li>`).join('');

  $$('#mail-list .mail').forEach((li) => {
    $('.mail-row', li).onclick = async () => {
      li.classList.toggle('open');
      if (!li.classList.contains('read')) {
        li.classList.add('read');
        await api(`/emails/${li.dataset.id}`, { method: 'PATCH', body: { status: 'lido' } });
        refreshStats();
      }
    };
    $$('[data-st]', li).forEach((b) => b.onclick = async () => {
      await api(`/emails/${li.dataset.id}`, { method: 'PATCH', body: { status: b.dataset.st } });
      toast(b.dataset.st === 'arquivado' ? 'E-mail arquivado no painel' : 'Marcado como respondido');
      if (b.dataset.st === 'arquivado') li.remove();
    });
    const gen = $('[data-gen-reply]', li);
    if (gen) {
      gen.onclick = () => busyAction(gen, 'Escrevendo…', async () => {
        const { body } = await api(`/emails/${li.dataset.id}/draft`, { method: 'POST' });
        $('[data-reply-text]', li).value = body;
        $('[data-reply-area]', li).hidden = false;
      });
      const save = $('[data-save-reply]', li);
      save.onclick = () => busyAction(save, 'Salvando…', async () => {
        await api(`/emails/${li.dataset.id}/draft/save`, { method: 'POST', body: { body: $('[data-reply-text]', li).value } });
        toast('Rascunho salvo no Gmail. Abra o Gmail para revisar e enviar.');
      });
    }
    $('[data-cat]', li).onchange = async (e) => {
      await api(`/emails/${li.dataset.id}`, { method: 'PATCH', body: { category: e.target.value } });
      toast('Categoria corrigida');
      loadEmails();
    };
  });
}

// ---------------------------------------------------------------------------
// Estudos
// ---------------------------------------------------------------------------
const listItems = (arr) => `<ul>${(arr || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;

function renderStudy(st) {
  const c = st.content;
  $('#study-today').innerHTML = `
    <div class="card-head"><h2>${st.day === new Date().toLocaleDateString('sv') ? 'Exercício de hoje' : 'Exercício de ' + esc(st.day.split('-').reverse().join('/'))}</h2>
      <span class="tag">~${esc(c.minutes)} min</span></div>
    <h3 class="study-topic">${esc(c.topic)}</h3>
    <p class="sub">${esc(c.why)}</p>
    <h4>Enunciado</h4><pre class="study-pre">${esc(c.exercise)}</pre>
    <h4>Passos sugeridos</h4>${listItems(c.steps)}
    <h4>Como conferir se acertou</h4>${listItems(c.checks)}
    <details><summary>Dicas (abra só se travar)</summary>${listItems(c.hints)}</details>
    <h4>Para responder em voz alta</h4>${listItems(c.interview_questions)}
    <div class="row-start" style="margin-top:14px">
      <button class="btn btn-primary" id="study-done" ${st.done_at ? 'disabled' : ''}>${st.done_at ? 'Concluído ✓' : 'Marcar como concluído'}</button>
      <button class="btn" id="study-new"><span class="spinner"></span><span class="label">Quero outro exercício</span></button>
    </div>`;
  $('#study-done').onclick = async () => { await api(`/study/${st.id}/done`, { method: 'POST' }); toast('Boa! Mais um dia de treino.'); loadStudy(); };
  $('#study-new').onclick = (e) => busyAction(e.currentTarget, 'Criando…', async () => { renderStudy(await api('/study/new', { method: 'POST' })); loadStudyHistory(); });
}

async function loadStudyHistory() {
  const all = await api('/study');
  $('#study-history').innerHTML = all.length ? all.map((st) => `<li data-id="${st.id}">
      <span class="tag">${esc(st.day.split('-').reverse().join('/'))}</span>
      <div class="grow"><div class="t">${esc(st.topic)}</div></div>
      <span class="s">${st.done_at ? '✓ concluído' : 'pendente'}</span></li>`).join('') : '<li class="empty" style="cursor:default">Nenhum exercício ainda.</li>';
  $$('#study-history [data-id]').forEach((li) => li.onclick = () => renderStudy(all.find((x) => String(x.id) === li.dataset.id)));
  const streak = all.filter((x) => x.done_at).length;
  $('#nav-study').textContent = streak || '';
}

async function loadStudy() {
  $('#study-today').innerHTML = '<p class="sub">Preparando o exercício de hoje (uns 30 segundos na primeira vez do dia)…</p>';
  try { renderStudy(await api('/study/today')); } catch (e) { $('#study-today').innerHTML = `<p class="flag">${esc(e.message)}</p>`; }
  loadStudyHistory();
}

// ---------------------------------------------------------------------------
// Perfil e execuções
// ---------------------------------------------------------------------------
async function loadProfile() {
  $('#profile-text').value = (await api('/profile')).content;
}
$('#btn-save-profile').onclick = async () => {
  try {
    await api('/profile', { method: 'PUT', body: { content: $('#profile-text').value } });
    toast('Perfil salvo. As próximas vagas já usam a versão nova.');
  } catch (e) { toast(e.message, true); }
};

async function loadRuns() {
  const runs = await api('/runs');
  const label = { emails: 'e-mails', classified: 'classificados', jobs: 'vagas novas', scored: 'avaliadas', labeled: 'etiquetas' };
  $('#runs').innerHTML = runs.length ? runs.map((r) => `<li class="run">
    <div class="run-head">
      <span>${r.ok === 1 ? '<b class="ok">✓</b>' : r.ok === 0 ? '<b class="err">✕</b>' : '…'} ${esc(toDate(r.started_at)?.toLocaleString('pt-BR'))}</span>
      <span class="sub">${esc(Object.entries(r.summary).map(([k, v]) => `${v} ${label[k] || k}`).join(' · '))}</span>
    </div><pre>${esc(r.log || '')}</pre></li>`).join('') : '<p class="empty">Nenhuma execução ainda. Clique em "Sincronizar agora".</p>';
  $$('.run-head').forEach((h) => h.onclick = () => h.parentElement.classList.toggle('open'));
}

// ---------------------------------------------------------------------------
// Sincronização e vaga manual
// ---------------------------------------------------------------------------
let pollTimer;
function setSyncing(on) {
  const b = $('#btn-sync');
  b.classList.toggle('loading', on);
  b.disabled = on;
  $('.label', b).textContent = on ? 'Sincronizando…' : 'Sincronizar agora';
  if (on && !pollTimer) {
    pollTimer = setInterval(async () => {
      const s = await refreshStats();
      if (!s.running) {
        clearInterval(pollTimer);
        pollTimer = null;
        const r = s.lastRun;
        toast(r?.ok ? 'Sincronização concluída' : 'Sincronização terminou com erro (veja Execuções)', !r?.ok);
        VIEWS[current].load();
      }
    }, 3000);
  }
}

$('#btn-sync').onclick = async () => {
  try {
    await api('/sync', { method: 'POST' });
    setSyncing(true);
  } catch (e) { toast(e.message, true); }
};

$('#btn-add').onclick = () => { $('#form-add').reset(); $('#dlg-add').showModal(); };
$('#dlg-add').addEventListener('close', async () => {
  if ($('#dlg-add').returnValue !== 'ok') return;
  const data = Object.fromEntries(new FormData($('#form-add')));
  try {
    await api('/jobs', { method: 'POST', body: data });
    toast('Vaga adicionada em "Salvas"');
    VIEWS[current].load();
  } catch (e) { toast(e.message, true); }
});

route();
setInterval(() => { if (current === 'overview' && !document.hidden) loadOverview().catch(() => {}); }, 60_000);
