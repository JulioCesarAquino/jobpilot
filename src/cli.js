import { db, addEvent } from './db.js';

const cmd = process.argv[2];

if (cmd === 'sync') {
  const { runSync } = await import('./pipeline.js');
  const res = await runSync();
  process.exit(res.ok ? 0 : 1);
}

if (cmd === 'demo') {
  // Dados de exemplo só para ver o painel funcionando (banco separado: data/demo.db).
  db.exec('DELETE FROM events; DELETE FROM jobs; DELETE FROM emails; DELETE FROM runs;');
  const emails = [
    ['Mariana (Tech Recruiter)', 'mariana@exemplo-softhouse.com.br', 'Oportunidade Dev PHP Pleno - remoto', 'recrutador', 'Recrutadora convidando para processo de Dev PHP Pleno remoto.', 'Responder com currículo e disponibilidade'],
    ['Gupy', 'noreply@gupy.io', 'Convite para teste técnico', 'entrevista', 'Convite para teste técnico de Laravel com prazo de 5 dias.', 'Agendar o teste até sexta'],
    ['LinkedIn Vagas', 'jobalerts-noreply@linkedin.com', '12 novas vagas para Laravel em Brasília', 'alerta_vaga', 'Alerta diário com 12 vagas de Laravel.', ''],
    ['Indeed', 'alert@indeed.com', 'Vagas de Desenvolvedor Full Stack', 'alerta_vaga', 'Alerta com vagas de Full Stack.', ''],
    ['Empresa Y', 'rh@empresa-y.com', 'Recebemos sua candidatura', 'candidatura', 'Confirmação automática de candidatura.', ''],
    ['RH Express', 'vagasurgente2026@gmail.com', 'Ganhe R$ 9.000 trabalhando 2h por dia', 'golpe', 'Oferta suspeita pedindo taxa de cadastro.', 'Ignorar e não responder'],
    ['Loja Z', 'news@lojaz.com', '50% OFF só hoje', 'promocao', 'Promoção de loja online.', ''],
  ];
  const insE = db.prepare(`INSERT INTO emails (gmail_id, uid, from_name, from_addr, subject, date, body, category, summary, action, classified, extracted, labeled)
                           VALUES (?, ?, ?, ?, ?, datetime('now', ?), ?, ?, ?, ?, 1, 1, 1)`);
  emails.forEach((e, i) => insE.run(`demo-${i}`, i, e[0], e[1], e[2], `-${i * 3} hours`, `Corpo de exemplo do e-mail: ${e[2]}`, e[3], e[4], e[5]));

  const jobs = [
    ['Desenvolvedor PHP/Laravel Pleno', 'Softhouse Alfa', 'Remoto', 'remoto', 'linkedin', 'R$ 7.000 - 8.500', 92, 'aplicar', ['Laravel e MySQL como stack principal', 'Pleno, remoto', 'Faixa dentro do esperado'], [], 'nova'],
    ['Full Stack Developer (Laravel + Vue)', 'Fintech Beta', 'Brasília, DF', 'hibrido', 'gupy', '', 88, 'aplicar', ['Laravel + Vue bate com a experiência', 'Híbrido no DF'], ['Salário não informado'], 'nova'],
    ['Back-end Node.js Pleno', 'Startup Gama', 'Remoto', 'remoto', 'linkedin', 'R$ 6.500', 76, 'talvez', ['Node.js é stack secundária', 'Remoto e faixa ok'], [], 'salva'],
    ['Desenvolvedor Laravel', 'Agência Delta', 'Brasília, DF', 'presencial', 'indeed', 'R$ 6.000', 81, 'aplicar', ['Laravel', 'Presencial no DF'], [], 'aplicada'],
    ['Senior Software Engineer (PHP)', 'Global Corp', 'Remote', 'remoto', 'linkedin', 'USD', 34, 'descartar', ['PHP bate'], ['Exige inglês fluente'], 'nova'],
    ['Desenvolvedor Full Stack React/Laravel', 'E-commerce Épsilon', 'Remoto', 'remoto', 'programathor', 'R$ 7.500', 85, 'aplicar', ['React + Laravel', 'Experiência com e-commerce (Matrecub)'], [], 'entrevista'],
    ['Desenvolvedor Java Pleno', 'Banco Zeta', 'São Paulo, SP', 'hibrido', 'gupy', '', 18, 'descartar', ['Stack diferente'], ['Híbrido fora do DF', 'Java'], 'nova'],
    ['Dev PHP Júnior', 'Consultoria Eta', 'Remoto', 'remoto', 'indeed', 'R$ 3.500', 41, 'descartar', ['PHP'], ['Vaga júnior', 'Salário abaixo da faixa'], 'descartada'],
    ['Engenheiro de Software Pleno - Laravel', 'HealthTech Teta', 'Remoto', 'remoto', 'gupy', 'R$ 8.000', 90, 'aplicar', ['Laravel, filas e integrações', 'Remoto'], [], 'proposta'],
    ['Desenvolvedor Back-end PHP', 'Varejo Iota', 'Brasília, DF', 'hibrido', 'linkedin', '', 79, 'talvez', ['PHP', 'Híbrido no DF'], ['Framework não informado'], 'recusada'],
  ];
  const insJ = db.prepare(`INSERT INTO jobs (url_key, url, title, company, location, workplace, source, salary, score, verdict, reasons, red_flags, status, email_id, created_at, applied_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, datetime('now', ?), CASE WHEN ? IN ('aplicada','entrevista','proposta','recusada') THEN datetime('now', '-2 days') END) RETURNING id`);
  jobs.forEach((j, i) => {
    const r = insJ.get(`demo:${i}`, 'https://example.com/vaga/' + i, j[0], j[1], j[2], j[3], j[4], j[5], j[6], j[7], JSON.stringify(j[8]), JSON.stringify(j[9]), j[10], `-${i % 6} days`, j[10]);
    addEvent(r.id, 'triagem', `Nota ${j[6]} (${j[7]})`);
  });
  db.prepare(`INSERT INTO runs (finished_at, ok, summary, log) VALUES (datetime('now'), 1, ?, ?)`)
    .run(JSON.stringify({ emails: 7, classified: 7, jobs: 10, scored: 10, labeled: 4 }), 'Execução de demonstração');
  console.log('Dados de demonstração criados em data/demo.db');
}
