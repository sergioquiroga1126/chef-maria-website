#!/usr/bin/env bash
# Copies the shared proposal files from the Lead Manager and keeps this site's own import paths.
set -euo pipefail
LM="${LM:-$HOME/Projects/chef-maria-lead-manager-deploy}"
cp "$LM/functions/_shared/chef-maria-knowledge.js" functions/_shared/chef-maria-knowledge.js
cp "$LM/functions/api/leads/[id]/agent.js" "functions/api/leads/[id]/agent.js"
python3 - <<'PY'
from pathlib import Path
p = Path("functions/api/leads/[id]/agent.js")
t = p.read_text(encoding="utf-8")
t = t.replace('"../../../../public/proposal-calculator.js"', '"../../../../proposal-calculator.js"')
p.write_text(t, encoding="utf-8")
PY
if grep -rn "public/proposal-calculator" functions; then
  echo "STOP: a file still points at public/proposal-calculator.js"
  exit 1
fi
echo "Synced. Check what changed with: git diff --stat"
