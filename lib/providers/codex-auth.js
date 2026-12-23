'use strict';
// Codex 的自定义 provider 常用 env_key = "OPENAI_API_KEY"。
// lan-agent / pm2 的环境里没有这个变量时，从 ~/.codex/auth.json 补一份，
// 避免 "Missing environment variable: `OPENAI_API_KEY`"。
const fs = require('fs');
const os = require('os');
const path = require('path');

function withCodexAuth(env) {
  const out = { ...(env || {}) };
  if (out.OPENAI_API_KEY) {
    return out;
  }
  try {
    const home = out.CODEX_HOME || path.join(os.homedir(), '.codex');
    const d = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
    if (d && typeof d.OPENAI_API_KEY === 'string' && d.OPENAI_API_KEY) {
      out.OPENAI_API_KEY = d.OPENAI_API_KEY;
    }
  } catch {}
  return out;
}

module.exports = { withCodexAuth };
