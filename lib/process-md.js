'use strict';
// §4.6 任务叙事文件(process.md):由 daemon 自动生成,只搬 events + Milestone 块的真实记录。
// 生成源:events.jsonl 中与该 task 相关的事件 + sessions messages 里的 ## Milestone 块。

const fs = require('fs');
const store = require('./store');
const { shared } = require('./events');
const { toCst } = require('./time');
const { extractMilestone } = require('./result');
const P = require('./paths');

const STATUS_LABEL = { pending: '未开始', in_progress: '进行中', verifying: '验收中', completed: '已完成', terminated: '已终止' };

function relatedToTask(ev, taskId) {
  if (ev.target === taskId) return true;
  if (String(ev.target).startsWith('sess-') && ev.payload?.task_id === taskId) return true;
  return false;
}

// 事件 kind → 时间线文本
function describeEvent(ev, task) {
  const p = ev.payload || {};
  switch (ev.kind) {
    case 'task_created':
      return [`任务创建。原始需求:`, `> ${task.requirements || ''}`];
    case 'task_updated':
      return [`任务更新: ${(p.fields || []).join(', ') || '元数据'}`];
    case 'worker_assigned':
      return [`派给 worker \`${p.worker}\``];
    case 'session_created':
      return [`创建 session \`${ev.target}\`(worker \`${p.worker}\`)`];
    case 'session_finished':
      return [`session \`${ev.target}\` 结束 (${p.status})`];
    case 'milestone_appended':
      return [`(milestone) ${p.summary || ''}`];
    case 'task_completed': {
      const lines = [`任务交付:`];
      const manifest = task.result_path && require('fs').existsSync(task.result_path)
        ? store.readJson(task.result_path)
        : null;
      if (manifest?.summary) lines.push(`- **摘要**: ${manifest.summary}`);
      lines.push(`- **验收模式**: ${manifest?.verification?.mode || p.verification || 'none'}`);
      if (manifest?.result_files?.length) {
        lines.push(`- **产出**: ${manifest.result_files.map((f) => f.path).join('、')}`);
      }
      return lines;
    }
    case 'task_failed':
      return [`任务失败: ${p.error?.message || p.summary || ''}`];
    case 'task_aborted':
      return [`任务终止 (${p.reason || 'user_requested'})`];
    default:
      return null; // 其他事件不进时间线
  }
}

function renderProcessMd(taskId) {
  const task = store.loadTask(taskId);
  if (!task) return null;
  const lines = [];
  lines.push(`# 任务:${task.title}`);
  lines.push('');
  lines.push(`**ID**: ${task.id}`);
  lines.push(`**创建**: ${toCst(task.created_at)} by ${task.created_by}`);
  lines.push(`**当前状态**: ${STATUS_LABEL[task.status] || task.status}`);
  lines.push(`**最后更新**: ${toCst(task.updated_at)}`);
  if (task.result_path) lines.push(`**产出**: ${task.result_path}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 时间线');
  lines.push('');

  // 聚合事件 + Milestone 块。只收任务创建之后的记录,避免同 id 复用时的旧事件混入。
  const items = [];
  shared().replay((ev) => {
    if (!relatedToTask(ev, taskId)) return;
    if (ev.ts && ev.ts < task.created_at) return;
    const desc = describeEvent(ev, task);
    if (desc) items.push({ ts: ev.ts, actor: ev.actor, lines: desc, milestone: false });
  });
  for (const s of store.listSessions(taskId)) {
    for (const m of s.messages) {
      const mil = extractMilestone(m.content);
      if (mil) items.push({ ts: m.ts, actor: s.worker, lines: [`(milestone) ${mil.summary || ''}`], milestone: true });
    }
  }
  items.sort((a, b) => (a.ts < b.ts ? -1 : 1));

  for (const it of items) {
    lines.push(`### ${toCst(it.ts)} — ${it.actor}`);
    for (const l of it.lines) lines.push(l);
    lines.push('');
  }
  return lines.join('\n');
}

// 重新生成并写盘;返回文件路径或 null
function regenerate(taskId) {
  const md = renderProcessMd(taskId);
  if (!md) return null;
  fs.mkdirSync(P.taskDir(taskId), { recursive: true });
  fs.writeFileSync(P.processMdFile(taskId), md);
  return P.processMdFile(taskId);
}

module.exports = { renderProcessMd, regenerate };
