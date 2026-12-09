#!/usr/bin/env bash
# Deploy por "pull": confere a branch production no GitHub e, se tiver commit novo,
# atualiza a cópia de produção e reinicia o serviço. Roda a cada 5 min pelo jobpilot-deploy.timer.
# Arquivos fora do git (.env, profile.md, data/) nunca são tocados.
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/.local/share/jobpilot}"
BRANCH="${DEPLOY_BRANCH:-production}"
cd "$APP_DIR"

git fetch --quiet origin "$BRANCH"
local_rev=$(git rev-parse HEAD)
remote_rev=$(git rev-parse "origin/$BRANCH")
[ "$local_rev" = "$remote_rev" ] && exit 0

echo "[$(date '+%d/%m %H:%M:%S')] Deploy ${local_rev:0:7} -> ${remote_rev:0:7}"
old_lock=$(git show HEAD:package-lock.json | sha1sum)
git reset --quiet --hard "origin/$BRANCH"
if [ "$old_lock" != "$(sha1sum < package-lock.json)" ]; then
  echo "Dependências mudaram: npm ci"
  npm ci --omit=dev --no-audit --no-fund
fi
systemctl --user restart jobpilot.service
echo "Deploy concluído: $(git log -1 --format='%h %s')"
