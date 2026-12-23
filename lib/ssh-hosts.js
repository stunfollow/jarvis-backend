'use strict';
// 读出本机 ~/.ssh/config 里配置好的 Host 别名,给「远程设备 → SSH」下拉用。
// 只做一件事:把 Host 行里的别名收集起来(跳过通配符),不解析其它字段。
const fs = require('fs');
const os = require('os');
const path = require('path');

function parseSshConfig(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^host\s+(.+)$/i.exec(line);
    if (!m) continue;
    for (const token of m[1].trim().split(/\s+/)) {
      if (!token || /[*?]/.test(token) || token.startsWith('!')) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function defaultSshConfigPath() {
  return path.join(os.homedir(), '.ssh', 'config');
}

function listSshHosts() {
  try {
    return parseSshConfig(fs.readFileSync(defaultSshConfigPath(), 'utf8'));
  } catch {
    return [];
  }
}

module.exports = { parseSshConfig, listSshHosts, defaultSshConfigPath };
