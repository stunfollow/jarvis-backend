'use strict';
// 远端会话/Agent 的公共逻辑：建话题、映射成手机 API 的形状、原生会话标题覆盖。

const DEFAULT_TITLE = '新对话';

function nowIso() { return new Date().toISOString(); }

function newTalkId() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  const time = `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `talk-${date}-${time}-${ms}`;
}

function agentLabel(agent) {
  if (!agent) return '';
  return agent.display_name || agent.name || agent.id;
}

function listAgents(core) {
  return core.store.listAgents().filter((a) => a && a.enabled !== false);
}

function resolveAgent(core, idOrAlias, defaultId) {
  const raw = String(idOrAlias || '').trim();
  const agents = listAgents(core);
  if (raw) {
    for (const a of agents) {
      const ids = [a.id, a.workbench_id, a.phone_id, a.display_name, a.name]
        .concat(Array.isArray(a.aliases) ? a.aliases : [])
        .filter(Boolean)
        .map((x) => String(x));
      if (ids.includes(raw)) return a;
    }
  }
  const did = String(defaultId || '').trim();
  if (did) {
    for (const a of agents) {
      if (String(a.id) === did || String(a.workbench_id) === did) return a;
    }
  }
  return agents[0] || null;
}

function mapAgent(a, online = true) {
  const remote = !!(a.remote && a.remote.url);
  return {
    id: a.id,
    name: agentLabel(a),
    framework: a.framework || '',
    dir: a.cwd || '',
    online: remote ? !!online : true,
    remote,
    aliases: [a.workbench_id, a.phone_id].concat(Array.isArray(a.aliases) ? a.aliases : []).filter(Boolean),
  };
}

function mapTalk(t, agent) {
  return {
    id: t.id,
    title: t.name || DEFAULT_TITLE,
    agentId: t.worker,
    agentName: agentLabel(agent) || t.worker,
    updatedAt: t.updated_at || t.created_at || null,
    createdAt: t.created_at || null,
    messageCount: Array.isArray(t.messages) ? t.messages.length : 0,
    status: t.status || 'idle',
    runtime: t.runtime || 'structured',
    source: 'lan-agent',
  };
}

// Workbench 把工具挂在 assistant 消息的 tools 数组里；手机端按 meta.kind=tool 渲染。
// 与 phone-gateway 保持一致，避免两个后端显示不同。
function mapMessages(talk) {
  const out = [];
  const seenToolCards = new Set();
  const messages = Array.isArray(talk.messages) ? talk.messages : [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && Array.isArray(m.tools)) {
      m.tools.forEach((tool, j) => {
        const key = `${tool.name || '工具'}|${JSON.stringify(tool.input || {})}`;
        if (seenToolCards.has(key)) return;
        seenToolCards.add(key);
        out.push({
          id: `${i}-tool-${j}`,
          role: 'assistant',
          content: '',
          ts: m.ts || null,
          meta: {
            kind: 'tool',
            name: tool.name || '工具',
            detail: tool.input ? JSON.stringify(tool.input).slice(0, 2000) : (tool.result || ''),
          },
        });
      });
    }
    if (!m.content) return;
    const c = String(m.content).trim();
    if (m.role === 'assistant' && c.length === 0) return;
    if (m.role === 'assistant' && c === 'No response requested.') return;
    if (m.role === 'assistant' && /^\[tool_(use|result)/.test(c)) return;
    if (m.role === 'user' && (
      /^---\s*项目/.test(c) ||
      /^---\s*(CLAUDE|AGENTS)\.md/.test(c) ||
      /^#\s*AGENTS\.md instructions/.test(c) ||
      /^<environment_context>/.test(c) ||
      /^<user_instructions>/.test(c) ||
      /^<turn_aborted>/.test(c) ||
      /^<INSTRUCTIONS>/.test(c) ||
      /^<(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>/i.test(c) ||
      /^Base directory for this skill/i.test(c) ||
      /^##\s*Context Usage\b/i.test(c)
    )) return;
    let content = String(m.content);
    if (m.role === 'user' && content.trimStart().startsWith('手机端文件工作区：')) {
      const i = content.indexOf('\n\n');
      if (i >= 0) content = content.slice(i + 2);
    }
    out.push({
      id: `${i}-${m.role}`,
      role: m.role,
      content,
      ts: m.ts || null,
      meta: m.result ? { kind: 'result', result: m.result } : undefined,
    });
  });
  return out;
}

function createTalk(core, { title, agent, actor = 'ronnie' }) {
  if (!agent) throw new Error('agent 不能为空');
  const name = String(title || '').trim() || DEFAULT_TITLE;
  const talk = core.actions.createChatSession({
    worker: agent.id,
    actor,
    name,
    runtime: 'structured',
  });
  return talk;
}

// 原生会话标题：Claude 以 custom-title 为准（PC TUI /rename）。按 Agent cwd 拉一次列表。
function nativeTitleMap(core, agent, limit = 200) {
  const map = new Map();
  try {
    const fw = core.store.loadFramework(agent.framework);
    const frameworkName = (fw && fw.name) || agent.framework || 'claude-code';
    const list = core.nativeSessions.listNativeSessions({ agent, frameworkName, limit });
    for (const s of list) {
      if (s && s.id && s.title && s.source === 'claude') map.set(s.id, s.title);
    }
  } catch {}
  return map;
}

function withNativeTitle(talk, agent, titleMap) {
  if (!talk || !talk.agent_session_id || !titleMap) return talk;
  const title = titleMap.get(talk.agent_session_id);
  if (title && title !== talk.name) return { ...talk, name: title };
  return talk;
}

module.exports = {
  nowIso,
  newTalkId,
  listAgents,
  resolveAgent,
  agentLabel,
  mapAgent,
  mapTalk,
  mapMessages,
  createTalk,
  nativeTitleMap,
  withNativeTitle,
};
