import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Acha o executável do Claude Code mesmo quando o PATH é outro (nvm, cron, systemd). */
function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  try { return execFileSync('which', ['claude'], { encoding: 'utf8' }).trim(); } catch { /* segue */ }
  const home = homedir();
  const candidates = [join(home, '.local/bin/claude'), join(home, '.claude/local/claude'), '/usr/local/bin/claude'];
  const nvm = join(home, '.nvm/versions/node');
  if (existsSync(nvm)) for (const v of readdirSync(nvm)) candidates.push(join(nvm, v, 'bin/claude'));
  return candidates.find((c) => existsSync(c)) || 'claude';
}
const CLAUDE_BIN = findClaude();

const MODEL = process.env.CLAUDE_MODEL || 'haiku';
const TIMEOUT_MS = 180_000;

/**
 * Pergunta ao Claude Code (modo headless) e devolve a resposta já validada pelo JSON Schema.
 * Usa o login do Claude Code desta máquina: não precisa de chave de API.
 */
export function askClaude(prompt, schema, { model = MODEL } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--model', model,
      '--tools', '',
      '--no-session-persistence',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(schema),
    ];
    const child = spawn(CLAUDE_BIN, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Claude demorou demais para responder'));
    }, TIMEOUT_MS);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Não consegui rodar o Claude Code: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try { parsed = JSON.parse(out); } catch {
        return reject(new Error(`Resposta inválida do Claude (código ${code}): ${(err || out).slice(0, 400)}`));
      }
      if (parsed.is_error || !parsed.structured_output) {
        return reject(new Error(`Claude retornou erro: ${String(parsed.result || err).slice(0, 400)}`));
      }
      resolve(parsed.structured_output);
    });

    child.stdin.end(prompt);
  });
}
