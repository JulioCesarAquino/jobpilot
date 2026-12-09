# Jobpilot

> Piloto automático da busca de emprego.

Robô que lê o seu Gmail, separa os e-mails de recrutadores, retornos, alertas de vaga, golpes e promoções,
extrai as vagas dos alertas, dá uma nota de 0 a 100 para cada uma em relação ao seu perfil e mostra tudo
num painel dark em http://localhost:4321.

A triagem usa o **Claude Code** instalado e logado nesta máquina (modo headless). Não precisa de chave de API.

## Primeira configuração

1. Gere uma senha de app em https://myaccount.google.com/apppasswords. A conta precisa ter verificação em duas etapas.
2. Abra o arquivo `.env` e cole a senha em `GMAIL_APP_PASSWORD=` (com ou sem espaços).
3. Crie alertas diários de vaga para esse e-mail no LinkedIn, Gupy, Indeed e Programathor.
4. Copie `profile.example.md` para `profile.md` e preencha (ou use a aba **Meu perfil** do painel). É com ele que o robô
   dá as notas. O `profile.md` fica fora do git porque tem pretensão salarial.

## Uso

```bash
nvm use            # Node 22
npm start          # sobe o painel em http://localhost:4321 e sincroniza a cada 2 h (7h às 22h)
npm run sync       # roda uma sincronização só, pelo terminal
npm run demo       # painel com dados de exemplo (banco separado: data/demo.db)
```

## O que ele faz por vaga

Na gaveta de cada vaga do painel:

- **Descrição:** busca no site da vaga (ou você cola) e a vaga é reavaliada com o texto completo.
- **Currículo sob medida:** o Claude escolhe e reordena os itens do currículo-mestre (`resume.json`, fora do git;
  veja `resume.example.json`). O código descarta qualquer item, projeto ou competência que não exista no mestre.
  Gera o PDF e mostra o que foi destacado e o que estudar antes da entrevista.
- **Kit de candidatura:** apresentação curta, pretensão salarial, carta e respostas para as perguntas comuns, com botão de copiar.
- **Preencher no navegador:** abre o Chrome (com perfil próprio em `data/browser-profile`, onde você faz login uma vez),
  preenche os campos que reconhece e anexa o currículo. Não preenche CPF, data de nascimento, endereço nem senha,
  não marca termos de aceite e **nunca clica em enviar**. Desativado para links do LinkedIn.

Na aba **E-mails**, para recrutadores e entrevistas: **Escrever resposta** gera um rascunho, que você revisa e salva
nos **rascunhos do Gmail**. Quem envia é você.

Na aba **Estudos**: um exercício por dia para fazer sem IA, escolhido pelo que as vagas e as lacunas dos currículos pedem.

## Como funciona

```
Gmail (IMAP) → classificação (Claude) → extração das vagas dos alertas (Claude) → nota (Claude) → etiquetas no Gmail
                                                                                              ↓
                                                                        painel: vagas, kanban, e-mails, execuções
```

- **Etiquetas no Gmail:** `Jobpilot/Recrutador`, `Jobpilot/Entrevista`, `Jobpilot/Alertas`, `Jobpilot/Candidaturas`,
  `Jobpilot/Retorno negativo`, `Jobpilot/Suspeito`. O robô só adiciona etiquetas: não apaga, não arquiva e não responde e-mails.
- **Banco:** SQLite em `data/jobpilot.db`.
- **Configurações:** `.env` (intervalo, horário, modelo, etiquetas).

## Produção no próprio PC

O Jobpilot roda como serviço do usuário (systemd), separado da pasta de desenvolvimento:

| Pasta | Para quê |
| --- | --- |
| `~/Projects/jobpilot` | desenvolvimento (branch `main`) |
| `~/.local/share/jobpilot` | produção (branch `production`), com o `.env`, o `profile.md` e o banco reais |

```bash
deploy/install.sh git@github.com:JulioCesarAquino/jobpilot.git   # uma vez só
```

- `jobpilot.service` sobe o painel no login e reinicia se cair.
- `jobpilot-deploy.timer` confere a branch `production` a cada 5 minutos. Se houver commit novo, baixa,
  roda `npm ci` quando as dependências mudam e reinicia o serviço.

**Publicar uma versão:** `git push origin main:production` (ou abra um PR da `main` para a `production`).

```bash
systemctl --user status jobpilot                 # está rodando?
journalctl --user -u jobpilot -f                 # logs do painel e das sincronizações
journalctl --user -u jobpilot-deploy             # histórico dos deploys
```

## Acesso pelo celular (Tailscale)

O painel escuta só em `127.0.0.1`. Para abrir de fora de casa sem expor nada na internet:

```bash
curl -fsSL https://tailscale.com/install.sh | sh   # instala (pede sudo)
sudo tailscale up                                  # login no navegador
sudo tailscale serve --bg 4321                     # publica o painel só para os seus aparelhos
tailscale serve status                             # mostra o endereço https://<pc>.<tailnet>.ts.net
```

Instale o app do Tailscale no celular com a mesma conta e abra o endereço mostrado.
