#!/usr/bin/env node
'use strict';
// 把旧数据目录里的本机 Agent 配置导入 jarvis-backend 的 data_dir/agents。
// 只导入本机 Agent：remote 有值、enabled=false 的跳过。
// 用法: node tools/import-agents.js --from <旧数据目录> --to ~/.jarvis-local

const fs = require('fs');
const os = require('os');
const path = require('path');

function expandHome(p) {
  return String(p || '').replace(/^~(?=$|\/)/, os.homedir());
}
function parseArgv() {
  const out = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    out[key] = val;
    if (val) i++;
  }
  return out;
}

const cli = parseArgv();
if (!cli.from) {
  console.error('用法: node tools/import-agents.js --from <旧数据目录> --to ~/.jarvis-local');
  process.exit(1);
}
const from = expandHome(cli.from);
const to = expandHome(cli.to || '~/.jarvis-local');
const outDir = path.join(to, 'agents');
fs.mkdirSync(outDir, { recursive: true });

function frameworkName(fw) {
  if (!fw) return '';
  if (typeof fw === 'string') return fw;
  return fw.name || '';
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const dirs = [path.join(from, 'agents'), path.join(from, 'phone-agents')];
const seen = new Set();
const imported = [];
const skipped = [];

for (const dir of dirs) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { continue; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const d = readJson(path.join(dir, name));
    if (!d || !d.id) continue;
    if (seen.has(d.id)) continue;
    const fw = frameworkName(d.framework);
    if (!fw) { skipped.push(`${d.id}: 无 framework`); continue; }
    if (d.enabled === false) { skipped.push(`${d.id}: disabled`); continue; }
    if (d.remote) { skipped.push(`${d.id}: remote`); continue; }
    if (!d.cwd) { skipped.push(`${d.id}: 无 cwd`); continue; }
    const out = {
      schema_version: 1,
      id: d.id,
      display_name: d.display_name || d.name || d.id,
      icon: d.icon || 'robot',
      framework: fw,
      cwd: d.cwd,
      capability_tags: Array.isArray(d.capability_tags) ? d.capability_tags : [],
      enabled: true,
      source: 'local',
      mode: d.mode || 'auto',
      effort: d.effort || 'medium',
      aliases: Array.isArray(d.aliases) ? d.aliases : []
    };
    fs.writeFileSync(path.join(outDir, `${d.id}.json`), JSON.stringify(out, null, 2) + '\n');
    seen.add(d.id);
    imported.push(d.id);
  }
}

console.log(`导入 ${imported.length} 个 Agent → ${outDir}`);
console.log(imported.sort().join(', '));
if (skipped.length) console.log(`跳过 ${skipped.length} 个：\n  ${skipped.join('\n  ')}`);
