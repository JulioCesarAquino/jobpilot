// Textos gerados com o Claude a partir dos fatos do candidato: kit de candidatura,
// rascunho de resposta a recrutadores e exercício de estudo do dia.
import { readFileSync } from 'node:fs';
import { db, PROFILE_PATH, parseJSON } from './db.js';
import { askClaude } from './claude.js';
import { loadMaster } from './resume.js';

const WRITER_MODEL = process.env.RESUME_MODEL || 'sonnet';
const profile = () => readFileSync(PROFILE_PATH, 'utf8');

function candidateFacts() {
  const m = loadMaster();
  return JSON.stringify({
    nome: m.name, contato: m.contact, disponibilidade: m.availability, fatos: m.facts, resumo: m.summary,
    experiencias: m.experience.map((e) => ({ cargo: e.title, empresa: e.company, periodo: e.period, itens: e.bullets.map((b) => b.text.replace(/<[^>]+>/g, '')) })),
    projetos: m.projects.map((p) => `${p.name}: ${p.text} (${p.tech})`),
    competencias: m.skills, formacao: m.education.replace(/<[^>]+>/g, ''), idiomas: (m.languages || '').replace(/<[^>]+>/g, ''),
  }, null, 1);
}

const RULES = `REGRAS: use SOMENTE fatos do perfil e do currículo do candidato. Nunca invente experiência, número, empresa ou tecnologia.
Quando faltar uma informação que só o candidato sabe, escreva um marcador entre colchetes, por exemplo [confirmar horário].
Português do Brasil, tom profissional, direto e cordial, sem exageros nem clichês ("sou apaixonado", "proativo").`;

// ---------------------------------------------------------------------------
// Kit de candidatura
// ---------------------------------------------------------------------------
const kitSchema = {
  type: 'object',
  properties: {
    pitch: { type: 'string', description: 'Apresentação de 2 frases para campos curtos ("fale sobre você" em poucas linhas).' },
    cover_letter: { type: 'string', description: 'Carta de apresentação de 120 a 180 palavras, específica para a vaga, sem saudação genérica.' },
    salary: { type: 'string', description: 'Resposta pronta para pretensão salarial, conforme o perfil.' },
    answers: {
      type: 'array',
      description: 'Respostas para as perguntas mais prováveis do formulário desta vaga (de 5 a 8).',
      items: {
        type: 'object',
        properties: { question: { type: 'string' }, answer: { type: 'string', description: 'De 2 a 5 frases.' } },
        required: ['question', 'answer'],
      },
    },
  },
  required: ['pitch', 'cover_letter', 'salary', 'answers'],
};

export async function generateKit(job) {
  const prompt = `Prepare o kit de candidatura deste candidato para a vaga abaixo.
${RULES}
Inclua entre as perguntas: por que quer trabalhar nesta empresa/vaga, um desafio técnico que resolveu, por que está buscando
uma nova oportunidade (o contrato atual termina em janeiro de 2027, sem conflito), disponibilidade para começar e
experiência com a principal tecnologia pedida. Se a vaga pedir algo que ele não tem, responda com honestidade e mostre o mais próximo que ele já fez.

VAGA:
Título: ${job.title}
Empresa: ${job.company || 'não informada'}
Local/modelo: ${[job.location, job.workplace].filter(Boolean).join(' · ') || 'não informado'}
Salário anunciado: ${job.salary || 'não informado'}
Descrição:
${job.description || '(sem descrição: use o título)'}

PERFIL (preferências, salário, restrições):
${profile()}

CURRÍCULO:
${candidateFacts()}`;
  return askClaude(prompt, kitSchema, { model: WRITER_MODEL });
}

// ---------------------------------------------------------------------------
// Rascunho de resposta a recrutador
// ---------------------------------------------------------------------------
const replySchema = {
  type: 'object',
  properties: { body: { type: 'string', description: 'Corpo do e-mail de resposta, com saudação e assinatura.' } },
  required: ['body'],
};

export async function draftReply(email) {
  const m = loadMaster();
  const prompt = `Escreva a resposta deste candidato ao e-mail abaixo, de um recrutador ou de um processo seletivo.
${RULES}
- Responda exatamente o que foi perguntado. Se pedirem horário, ofereça [opção de horário 1] e [opção de horário 2] para ele preencher.
- Se pedirem currículo, diga que segue em anexo (ele mesmo anexa).
- Se pedirem pretensão salarial, use a faixa do perfil.
- Assine como ${m.name.replace(/\b(\p{L})(\p{L}*)/gu, (_, a, b) => a + b.toLowerCase())}, com telefone e LinkedIn: ${m.contact.filter((c) => /\d{4}|linkedin/i.test(c)).join(' · ')}.
- Curto: no máximo 140 palavras.

E-MAIL RECEBIDO:
De: ${email.from_name} <${email.from_addr}>
Assunto: ${email.subject}
${(email.body || '').slice(0, 4000)}

PERFIL:
${profile()}

CURRÍCULO:
${candidateFacts()}`;
  return (await askClaude(prompt, replySchema, { model: WRITER_MODEL })).body;
}

// ---------------------------------------------------------------------------
// Estudo do dia: exercício para fazer SEM IA, guiado pelo que as vagas pedem
// ---------------------------------------------------------------------------
const studySchema = {
  type: 'object',
  properties: {
    topic: { type: 'string', description: 'Tema curto, ex.: "Filas no Laravel com jobs e retry"' },
    why: { type: 'string', description: 'Por que este tema agora, citando o que as vagas pedem.' },
    minutes: { type: 'integer' },
    exercise: { type: 'string', description: 'Enunciado completo do exercício prático, como num teste técnico.' },
    steps: { type: 'array', items: { type: 'string' }, description: 'Passos sugeridos, sem entregar o código.' },
    checks: { type: 'array', items: { type: 'string' }, description: 'Como ele mesmo confere se acertou (testes a escrever, comportamentos esperados).' },
    hints: { type: 'array', items: { type: 'string' }, description: 'Dicas para quando travar: nome de funções/conceitos e onde olhar na documentação oficial.' },
    interview_questions: { type: 'array', items: { type: 'string' }, description: '3 perguntas de entrevista sobre o tema para responder em voz alta.' },
  },
  required: ['topic', 'why', 'minutes', 'exercise', 'steps', 'checks', 'hints', 'interview_questions'],
};

function demandSignals() {
  const gaps = db.prepare(`SELECT resume_json FROM jobs WHERE resume_json IS NOT NULL ORDER BY resume_at DESC LIMIT 15`).all()
    .flatMap((r) => parseJSON(r.resume_json, {}).gaps || []);
  const titles = db.prepare(`SELECT title FROM jobs WHERE COALESCE(score, 0) >= 60 ORDER BY created_at DESC LIMIT 40`).all().map((r) => r.title);
  const descs = db.prepare(`SELECT substr(description, 1, 600) d FROM jobs WHERE description IS NOT NULL AND COALESCE(score, 0) >= 60 ORDER BY updated_at DESC LIMIT 6`).all().map((r) => r.d);
  return { gaps, titles, descs };
}

export async function generateStudy() {
  const recent = db.prepare(`SELECT topic FROM study ORDER BY id DESC LIMIT 10`).all().map((r) => r.topic);
  const { gaps, titles, descs } = demandSignals();
  const prompt = `Você é um mentor técnico. O candidato programa há anos com ajuda de IA e precisa voltar a resolver problemas SOZINHO,
porque vai fazer testes técnicos e entrevistas. Crie o exercício de estudo de HOJE.

- Deve ser feito sem IA, em 45 a 90 minutos, num projeto vazio, como um teste técnico real de vaga pleno.
- Escolha o tema pelo que as vagas estão pedindo e pelas lacunas abaixo. Se não houver dados, alterne entre os fundamentos:
  PHP puro (POO, arrays, closures), Laravel (rotas, Eloquent, validação, filas, testes com PHPUnit/Pest), SQL (JOINs, GROUP BY, índices),
  JavaScript/TypeScript, Node.js (APIs, async), Vue 3 e Git.
- Não repita os temas recentes: ${recent.join('; ') || 'nenhum ainda'}.
- Não entregue o código pronto. As dicas devem apontar conceitos e a documentação oficial.

PERFIL:
${profile()}

LACUNAS APONTADAS NOS CURRÍCULOS SOB MEDIDA:
${gaps.slice(0, 25).map((g) => `- ${g}`).join('\n') || '(nenhuma ainda)'}

TÍTULOS DAS VAGAS BOAS RECENTES:
${titles.join(' | ') || '(nenhuma ainda)'}

TRECHOS DE DESCRIÇÕES:
${descs.join('\n---\n') || '(nenhum ainda)'}`;
  return askClaude(prompt, studySchema, { model: WRITER_MODEL });
}
