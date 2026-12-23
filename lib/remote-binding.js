'use strict';
// LAN 远端绑定:agent.remote.host 只是机器名时,从 lan-remotes.json 里补上 url/token。
// 背景:早期注册的远程 agent 只存了 host,于是聊天走 LAN Bridge 时拿不到 url,
// 表现就是"链接不上";SSH 终端那条路却能连(走 hc machine)。

// 机器名写法不统一(例如 host-b / host.b / Host B),比较时只留字母数字
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findLanRemote(remote, remotes = []) {
  if (!remote) return null;
  const keys = [remote.host, remote.agent_id, remote.display_name].filter(Boolean).map(norm);
  if (!keys.length) return null;
  return remotes.find((r) => {
    const names = [r.agent_id, r.display_name].filter(Boolean).map(norm);
    return names.some((n) => keys.includes(n));
  }) || null;
}

// 返回补齐后的 remote(不改原对象);不需要补时返回 null。
function bindAgentRemote(agent, remotes = []) {
  const remote = agent && agent.remote;
  if (!remote) return null;
  if (remote.url && remote.token) return null;
  const hit = findLanRemote(remote, remotes);
  if (!hit || !hit.url || !hit.token) return null;
  return { ...remote, url: hit.url, token: hit.token };
}

module.exports = { norm, findLanRemote, bindAgentRemote };
