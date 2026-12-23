'use strict';
// Chat 内嵌命令:打 /xxx 时由前端拦截并 POST /api/chat/command,daemon 路由到这里执行
// - 不依赖 worker 进程(纯本地操作)
// - 保持与 claude code / codex 命令风格一致(/help /cost /compact /clear /model)
// - 真实改动(清空 / 切 profile)由 daemon 端保证原子性

const fs = require('fs');
const path = require('path');
const P = require('./paths');
const actions = require('./actions');

function recentSessions(store, agentId) {
  const out = [];
  for (const t of store.listTalkSessions()) {
    if (!t || t.deleted || t.archived) continue;
    if (agentId && t.worker !== agentId) continue;
    out.push({
      id: t.id, kind: 'chat', name: t.name || '对话', worker: t.worker,
      status: t.status, updated_at: t.updated_at || t.created_at,
    });
  }
  for (const task of store.listTasks()) {
    if (!task || task.deleted || task.archived) continue;
    for (const s of store.listSessions(task.id)) {
      if (s.status === 'aborted') continue;
      if (agentId && s.worker !== agentId) continue;
      out.push({
        id: s.id, kind: 'task', name: task.title || s.id, worker: s.worker,
        status: s.status, updated_at: s.updated_at || task.updated_at || task.created_at,
      });
    }
  }
  return out.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

function loadSessionAny(store, id) {
  if (!id) return null;
  const talk = store.loadTalkSession(id);
  if (talk) return { kind: 'chat', session: talk };
  for (const task of store.listTasks()) {
    for (const s of store.listSessions(task.id)) {
      if (s.id !== id) continue;
      let full = s;
      try { full = store.loadSession(task.id, id) || s; } catch {}
      return { kind: 'task', session: full, task };
    }
  }
  return null;
}

function usageTotals(events, sessionId) {
  let input = 0, output = 0, cost = 0, samples = 0;
  try {
    for (const ev of events.replay()) {
      if (ev.kind !== 'usage_record') continue;
      const p = ev.payload || {};
      if (p.session_id !== sessionId && p.talk_id !== sessionId) continue;
      const u = p.usage || {};
      input += u.input_tokens || u.inputTokens || 0;
      output += u.output_tokens || u.outputTokens || 0;
      cost += u.total_cost_usd || u.costUSD || 0;
      samples++;
    }
  } catch {}
  return { input, output, cost, samples };
}

function sessionModel(events, sessionId) {
  let model = null;
  try {
    for (const ev of events.replay()) {
      if ((ev.kind === 'chat_started' || ev.kind === 'worker_dispatched')
          && ev.target === sessionId && ev.payload && ev.payload.model) {
        model = ev.payload.model;
      }
    }
  } catch {}
  return model;
}

// cc / codex 标准命令清单(对齐习惯,避免位置歧义):
// /new [name]    开始新对话(新建 talk session,不结束当前)
// /clear         清空当前 chat 面板 UI(不删 session 数据)
// /cost          显示当前 session 的 token / cost 用量
// /compact       重生成 process.md 摘要
// /model [slug]  查看 / 切换模型(codex 需 worker 重启)
// /help          显示可用命令
// 派活命令(注意:这些需要参数,不带参数时报错说明用法):
// /task <title>  快速创建任务并切到任务面板(本期先做 alias → /new)
// 不支持的命令统一报"未知命令" + /help 提示

// 注册的命令清单:每个返回 { ok, message, data? }
const COMMANDS = {
  // /new [name]:名称可选,允许空格;不填时由前端用默认名创建新会话
  async new(ctx) {
    const name = ctx.args.join(' ').trim();
    return { ok: true, action: 'new_session', name: name || null };
  },

  // /resume [id/名称] — 恢复最近的独立会话(不传参数 = 当前 agent 最近一条)
  async resume({ store, agent, sessionId, args }) {
    let list = recentSessions(store, agent && agent.id);
    if (!list.length) list = recentSessions(store, null);
    let target = null;
    if (args.length) {
      const q = args.join(' ').trim();
      target = list.find((t) => t.id === q)
        || list.find((t) => String(t.name || '').includes(q));
    } else {
      target = list[0] || null;
    }
    if (!target) return { ok: false, message: '没有可恢复的会话' };
    if (target.id === sessionId) {
      return { ok: true, message: `当前已经是: ${target.name || target.id}` };
    }
    return {
      ok: true,
      action: 'resume_session',
      session_id: target.id,
      agent_id: target.worker,
      kind: target.kind,
      message: `恢复会话: ${target.name || target.id}`,
    };
  },

  // /rename <新名称> — 重命名当前独立会话
  async rename({ store, sessionId, args }) {
    const name = args.join(' ').trim();
    if (!name) return { ok: false, message: '用法: /rename <新名称>' };
    if (!sessionId) return { ok: false, message: '没有当前会话' };
    const talk = store.loadTalkSession(sessionId);
    if (talk) {
      const updated = actions.renameChatSession(sessionId, name, 'ronnie');
      return { ok: true, message: `已重命名为: ${updated.name || name}` };
    }
    // 任务会话:改任务标题
    const found = loadSessionAny(store, sessionId);
    if (found && found.kind === 'task') {
      actions.updateTask(found.task.id, { title: name }, 'ronnie');
      return { ok: true, message: `任务已重命名为: ${name}` };
    }
    return { ok: false, message: '找不到当前会话' };
  },

  // /context — 当前会话的上下文概况与累计用量
  async context({ store, events, agent, sessionId }) {
    if (!sessionId) return { ok: false, message: '没有当前会话' };
    const found = loadSessionAny(store, sessionId);
    if (!found) return { ok: false, message: '找不到当前会话' };
    const s = found.session || {};
    const ag = agent || (s.worker ? store.loadAgent(s.worker) : null);
    const msgs = (s.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant');
    const u = usageTotals(events, sessionId);
    const model = sessionModel(events, sessionId);
    return {
      ok: true,
      message: [
        `会话: ${s.name || s.title || s.task_id || sessionId}`,
        `类型: ${found.kind === 'task' ? '任务会话' : '独立会话'}`,
        `Agent: ${ag ? (ag.display_name || ag.id) : (s.worker || '?')}`,
        `工作目录: ${ag && ag.cwd ? ag.cwd : '(未知)'}`,
        `消息: ${msgs.length} 条`,
        `模型: ${model || '(未知)'}`,
        `累计用量: input ${u.input} / output ${u.output} / cost $${u.cost.toFixed(4)} (${u.samples} 次)`,
      ].join('\n'),
    };
  },

  // /status — agent / 会话 / 任务运行状态
  async status({ store, agent, sessionId, supervisor }) {
    const tasks = store.listTasks().filter((t) => !t.deleted && !t.archived);
    const talks = store.listTalkSessions().filter((t) => !t.deleted && !t.archived);
    const activeTasks = tasks.filter((t) => ['pending', 'in_progress', 'verifying'].includes(t.status));
    const activeTalks = talks.filter((t) => t.status === 'active');
    const found = loadSessionAny(store, sessionId);
    const ag = agent || (found && found.session.worker ? store.loadAgent(found.session.worker) : null);
    let agentStatus = null;
    try { if (supervisor && ag) agentStatus = supervisor.agentStatus(ag.id); } catch {}
    return {
      ok: true,
      message: [
        'daemon: 在线',
        `Agent: ${ag ? (ag.display_name || ag.id) : '(未选择)'}`,
        `Agent 状态: ${agentStatus ? `task=${agentStatus.task || 'idle'} / chat=${agentStatus.chat || 'idle'}` : '(未知)'}`,
        `当前会话: ${found ? (found.session.name || found.session.title || found.session.task_id || sessionId) : '(无)'}`,
        `进行中任务: ${activeTasks.length} / ${tasks.length}`,
        `活跃会话: ${activeTalks.length} / ${talks.length}`,
      ].join('\n'),
    };
  },

  async help({ sessionId, args }) {
    return {
      ok: true,
      message: [
        '可用命令:',
        '  /new [name]      开始新对话(名称可选,不结束当前会话)',
        '  /resume [id/名]  恢复最近的独立会话',
        '  /rename <名称>   重命名当前独立会话',
        '  /context         当前会话上下文与累计用量',
        '  /status          agent / 会话 / 任务运行状态',
        '  /clear           清空当前 chat 面板 UI(不删 session)',
        '  /cost            当前会话的 token / cost 用量',
        '  /compact         重生成 process.md 摘要',
        '  /model [slug]    查看 / 切换当前 agent 模型(codex 需 worker 重启)',
        '  /help            显示本帮助',
        '',
        '所有命令本地执行,不会发送给 agent。',
      ].join('\n'),
    };
  },

  // /new [name]:前端收到 ok=true + action:new_session 后调 /api/talks 创建
  // (具体创建在前端,因为它持有 chatAgent / 显示名;daemon 端只认命令名)
  async cost({ sessionId, args, events, store }) {
    // 从 events.jsonl 累加当前 session 的 usage_record
    if (!events || !store) return { ok: false, message: '内部状态缺失' };
    if (!sessionId) return { ok: false, message: '没有当前会话' };
    let input = 0, output = 0, cost = 0, n = 0;
    try {
      for (const ev of events.replay()) {
        if (ev.kind !== 'usage_record') continue;
        const p = ev.payload || {};
        if (p.session_id !== sessionId && p.talk_id !== sessionId) continue;
        const u = p.usage || {};
        input += u.input_tokens || u.inputTokens || 0;
        output += u.output_tokens || u.outputTokens || 0;
        cost += u.total_cost_usd || u.costUSD || 0;
        n++;
      }
    } catch {}
    return {
      ok: true,
      message: `当前会话累计: ${n} 次 usage\ninput: ${input}\noutput: ${output}\ncost: $${cost.toFixed(4)}`,
      data: { input_tokens: input, output_tokens: output, cost_usd: cost, samples: n },
    };
  },

  async compact({ sessionId, args, store }) {
    if (!sessionId) return { ok: false, message: '没有当前会话' };
    // 找到 task_id
    const sess = store.loadTalkSession(sessionId);
    const taskId = sess && sess.task_id;
    try {
      require('./process-md').regenerate();
      return { ok: true, message: `已触发 process.md 重生成(task_id=${taskId || 'n/a'})` };
    } catch (e) {
      return { ok: false, message: `重生成失败: ${e.message}` };
    }
  },

  async clear({ sessionId, args, broadcast }) {
    // 前端收到 ok=true 后,自己清 DOM。这里只广播一个 meta 事件,前端订阅清空。
    if (broadcast) {
      broadcast({ kind: 'chat_cleared', actor: 'daemon', target: sessionId, payload: { session_id: sessionId } });
    }
    return { ok: true, message: '已通知前端清空 chat 面板' };
  },

  async model({ sessionId, args, agent, events }) {
    // 当前 agent 的 model 信息(从 events 里最近一次 chat_started / worker_dispatched 提取)
    let current = null;
    try {
      for (const ev of events.replay()) {
        if (ev.kind === 'chat_started' && ev.target === sessionId && ev.payload && ev.payload.model) {
          current = ev.payload.model;
        }
      }
    } catch {}
    if (!args.length) {
      return { ok: true, message: `当前模型: ${current || '(未知)'}\n切换示例: /model gpt-5-codex\n(codex 需 worker 重启,下一条消息生效)` };
    }
    // 真正的切换需要重启 worker;这里仅记录事件 + 提示前端当前选择
    events.append('model_switch_requested', 'daemon', sessionId, { from: current, to: args[0], agent_id: agent && agent.id });
    return {
      ok: true,
      message: `已请求切换到 ${args[0]} — codex worker 下次 spawn 时生效(本会话内仍是 ${current || '旧 model'})`,
    };
  },
};

// 入口:daemon 调过来
// ctx: { events, store, broadcast, agent, sessionId }
async function runCommand(cmd, args, ctx) {
  const handler = COMMANDS[cmd];
  if (!handler) return { ok: false, message: `未知命令: /${cmd}\n输入 /help 查看可用命令` };
  try {
    return await handler({ ...ctx, args });
  } catch (e) {
    return { ok: false, message: `执行 /${cmd} 失败: ${e.message}` };
  }
}

module.exports = { runCommand, COMMANDS };