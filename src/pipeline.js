import { db } from './db.js';
import { fetchNewEmails, applyLabels } from './gmail.js';
import { classifyEmails, extractJobs, scoreJobs } from './triage.js';

let running = null;

export const isRunning = () => Boolean(running);

/** Roda o ciclo completo: Gmail → classificação → extração de vagas → notas → etiquetas. */
export function runSync() {
  if (running) return running;
  running = (async () => {
    const run = db.prepare('INSERT INTO runs DEFAULT VALUES RETURNING id').get();
    const lines = [];
    const log = (msg) => {
      const line = `[${new Date().toLocaleTimeString('pt-BR')}] ${msg}`;
      lines.push(line);
      console.log(line);
    };
    const summary = {};
    let ok = 1;
    try {
      summary.emails = await fetchNewEmails(log);
      log(`${summary.emails} e-mails novos`);
      summary.classified = await classifyEmails(log);
      log(`${summary.classified} e-mails classificados`);
      summary.jobs = await extractJobs(log);
      log(`${summary.jobs} vagas novas extraídas dos alertas`);
      summary.scored = await scoreJobs(log);
      log(`${summary.scored} vagas avaliadas`);
      summary.labeled = await applyLabels(log);
      log(`${summary.labeled} etiquetas aplicadas no Gmail`);
    } catch (err) {
      ok = 0;
      log(`ERRO: ${err.message}`);
    }
    db.prepare(`UPDATE runs SET finished_at = datetime('now'), ok = ?, summary = ?, log = ? WHERE id = ?`)
      .run(ok, JSON.stringify(summary), lines.join('\n'), run.id);
    return { ok: Boolean(ok), summary, log: lines };
  })().finally(() => { running = null; });
  return running;
}
