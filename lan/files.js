'use strict';
// 手机文件工作区：每个话题一个 inbox/outbox，和 phone-gateway 的行为保持一致。
const fs = require('fs');
const path = require('path');

const SAFE_ID = /^[A-Za-z0-9._-]{1,160}$/;

function validTalkId(id) {
  return typeof id === 'string' && SAFE_ID.test(id) && id !== '.' && id !== '..';
}

function safeName(name) {
  const base = path.basename(String(name || '')).replace(/[\u0000-\u001f]/g, '').trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 128) : '';
}

function wsRoot(root, id) {
  return path.join(root, id);
}

function scopeDir(root, id, scope) {
  const s = scope === 'outbox' ? 'outbox' : 'inbox';
  const dir = path.join(wsRoot(root, id), s);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listScope(root, id, scope) {
  const dir = scopeDir(root, id, scope);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .map((name) => {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (!st.isFile()) return null;
        return { name, size: st.size };
      } catch { return null; }
    })
    .filter(Boolean);
}

function listFiles(root, id) {
  return listScope(root, id, 'inbox').concat(listScope(root, id, 'outbox'));
}

module.exports = { validTalkId, safeName, wsRoot, scopeDir, listScope, listFiles };
