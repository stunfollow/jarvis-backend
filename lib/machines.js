'use strict';
// 远端机器:复用用户 herdr `default` 会话里已经注册好的 SSH 机器。
// aw 是独立 hc 会话,机器列表不会自动共享,所以要按需补登记。

const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('./log');

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// SSH 目标给 hc 当机器名:别名原样保留,user@host 这种把非法字符换成 '-'
function machineNameFor(target) {
  const raw = String(target || '').trim();
  if (/^[A-Za-z0-9._-]+$/.test(raw)) return raw;
  return raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

// agent.remote.host 的写法五花八门(host-b / host-c / host-d),按名字/主机名模糊对上
function resolveMachine(host, machines = []) {
  const key = normalize(host);
  if (!key) return null;
  let hit = machines.find((m) => normalize(m.name) === key);
  if (hit) return hit.name;
  hit = machines.find((m) => {
    const n = normalize(m.name);
    return n && (key.includes(n) || n.includes(key));
  });
  if (hit) return hit.name;
  hit = machines.find((m) => {
    const h = normalize(m.host);
    return h && (h.includes(key) || key.includes(h));
  });
  return hit ? hit.name : null;
}

function defaultMachinesFile() {
  return path.join(os.homedir(), '.local', 'state', 'herdr-core', 'default', 'machines.json');
}

function readDefaultMachines() {
  try {
    const d = JSON.parse(fs.readFileSync(defaultMachinesFile(), 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
}

// 把 default 会话里的机器补进 aw 会话(已有同名就跳过)。返回 aw 现在的机器列表。
async function ensureMachines(runtime, { reuse = true } = {}) {
  let list = [];
  try {
    const r = await runtime.listMachines();
    list = (r && r.machines) || [];
  } catch (e) {
    log.warn(`[machines] 读取 aw 机器列表失败: ${e.message}`);
  }
  const have = new Set(list.map((m) => m.name));
  // 用户可以在设置里关掉「复用 herdr 已注册机器」,只用手动添加的
  for (const m of (reuse ? readDefaultMachines() : [])) {
    if (!m || !m.target || have.has(m.name)) continue;
    try {
      await runtime.addMachine({ target: m.target, name: m.name });
      have.add(m.name);
      log.info(`[machines] 已注册 ${m.name} (${m.target})`);
    } catch (e) {
      log.warn(`[machines] 注册 ${m.name} 失败: ${e.message}`);
    }
  }
  try {
    const r = await runtime.listMachines();
    return (r && r.machines) || list;
  } catch {
    return list;
  }
}

async function resolveForAgent(agent, runtime) {
  if (!agent || !agent.remote) return null;
  // host 既是 LAN 绑定的名字,也可能被当成机器名;SSH 目标单独放 remote.machine,优先用它
  const target = agent.remote.machine || agent.remote.host;
  if (!target) return null;
  let machines = [];
  try {
    const r = await runtime.listMachines();
    machines = (r && r.machines) || [];
  } catch {}
  return resolveMachine(target, machines);
}

module.exports = { normalize, machineNameFor, resolveMachine, readDefaultMachines, ensureMachines, resolveForAgent, defaultMachinesFile };
