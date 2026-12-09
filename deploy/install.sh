#!/usr/bin/env bash
# Instala o Jobpilot como serviço do usuário (systemd --user): liga no boot e faz deploy da branch production.
# Uso: deploy/install.sh <url-do-repositório>
set -euo pipefail

REPO="${1:?Informe a URL do repositório (ex.: git@github.com:usuario/jobpilot.git)}"
APP_DIR="${APP_DIR:-$HOME/.local/share/jobpilot}"
UNIT_DIR="$HOME/.config/systemd/user"
NODE_DIR="$(dirname "$(command -v node)")"

node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Precisa do Node >= 22.13 (rode: nvm use 22)"); process.exit(1) }'

if [ ! -d "$APP_DIR/.git" ]; then
  git clone --branch production "$REPO" "$APP_DIR"
fi
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund
[ -f .env ] || cp .env.example .env

mkdir -p "$UNIT_DIR"
for unit in jobpilot.service jobpilot-deploy.service jobpilot-deploy.timer; do
  sed -e "s#@APP_DIR@#$APP_DIR#g" -e "s#@NODE_DIR@#$NODE_DIR#g" "deploy/$unit" > "$UNIT_DIR/$unit"
done
systemctl --user daemon-reload
systemctl --user enable --now jobpilot.service jobpilot-deploy.timer
echo "Pronto. Painel: http://localhost:$(grep -E '^PORT=' .env | cut -d= -f2 || echo 4321)"
echo "Para ligar mesmo sem fazer login no PC: sudo loginctl enable-linger $USER"
