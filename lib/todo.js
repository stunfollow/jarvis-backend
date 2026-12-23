'use strict';
// 飞书个人待办(lark-cli task):列表 / 完成 / 新建 / 编辑。
// 字段映射参考 Dashboard(lark.rs parse_personal_task)。

const lark = require('./lark');

const MAX_PAGES = 20;
const PAGE_SIZE = 100;

function statusLabel(status) {
  return status === 'done' ? '已完成' : '待办';
}

function parseTodo(item) {
  if (!item || !item.guid) return null;
  const dueTs = item.due && item.due.timestamp ? Number(item.due.timestamp) : 0;
  const completedTs = item.completed_at ? Number(item.completed_at) : 0;
  const status = item.status || 'todo';
  return {
    id: item.guid,
    taskId: item.task_id || '',
    title: item.summary || '未命名待办',
    status,
    statusLabel: statusLabel(status),
    dueAt: dueTs > 0 ? new Date(dueTs).toISOString() : null,
    dueAllDay: !!(item.due && item.due.is_all_day),
    completedAt: completedTs > 0 ? new Date(completedTs).toISOString() : null,
    description: item.description || '',
    url: item.url || '',
  };
}

function nextPageToken(data) {
  const t = data && (data.page_token || data.next_page_token);
  return typeof t === 'string' && t ? t : null;
}

async function list({ includeCompleted = false, completedPages = 3 } = {}) {
  const items = [];
  let pageToken = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const params = { type: 'my_tasks', page_size: PAGE_SIZE, completed: false };
    if (pageToken) params.page_token = pageToken;
    const data = await lark.runLark(['task', 'tasks', 'list', '--as', 'user'], params);
    for (const it of (data && data.items) || []) items.push(it);
    if (!data || data.has_more === false) break;
    const next = nextPageToken(data);
    if (!next || next === pageToken) break;
    pageToken = next;
  }
  const todos = items.map(parseTodo).filter(Boolean);
  todos.sort((a, b) => {
    const ad = a.status === 'done';
    const bd = b.status === 'done';
    if (ad !== bd) return ad ? 1 : -1;
    if (a.dueAt && b.dueAt) return a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : a.title.localeCompare(b.title, 'zh-Hans-CN');
    if (a.dueAt) return -1;
    if (b.dueAt) return 1;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });
  // 已完成:飞书列表要单独用 completed:true 拉;小窗的「全部 / 已完成」要用到
  if (includeCompleted) {
    const doneRaw = [];
    let doneToken = null;
    for (let i = 0; i < completedPages; i++) {
      const params = { type: 'my_tasks', page_size: PAGE_SIZE, completed: true };
      if (doneToken) params.page_token = doneToken;
      // 失败必须上抛:静默返回空列表会让「已完成」永远空白,还会把残缺结果写成新鲜缓存
      const data = await lark.runLark(['task', 'tasks', 'list', '--as', 'user'], params);
      for (const it of (data && data.items) || []) doneRaw.push(it);
      if (!data || data.has_more === false) break;
      const next = nextPageToken(data);
      if (!next || next === doneToken) break;
      doneToken = next;
    }
    const done = doneRaw.map(parseTodo).filter((t) => t && t.status === 'done');
    done.sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')));
    todos.push(...done);
  }
  // open / completed 两次拉取可能有重叠(边界竞态),按 id 去重
  const byId = new Map();
  for (const t of todos) if (!byId.has(t.id)) byId.set(t.id, t);
  return [...byId.values()];
}

async function complete(taskId, completed = true) {
  const id = String(taskId || '').trim();
  if (!id) throw new Error('待办 ID 为空');
  await lark.runLark(['task', completed ? '+complete' : '+reopen', '--as', 'user', '--task-id', id]);
  return { ok: true };
}

async function currentOpenId() {
  const d = await lark.runLark(['auth', 'status']);
  const id = d && d.userOpenId;
  if (!id) throw new Error('无法获取飞书用户 open_id,请先运行 lark-cli auth login');
  return id;
}

async function create({ title, due, description } = {}) {
  const summary = String(title || '').trim();
  if (!summary) throw new Error('待办标题不能为空');
  const args = ['task', '+create', '--as', 'user', '--summary', summary, '--assignee', await currentOpenId()];
  if (due && String(due).trim()) args.push('--due', String(due).trim());
  if (description && String(description).trim()) args.push('--description', String(description).trim());
  await lark.runLark(args);
  return { ok: true };
}

async function update(id, { title, description, due } = {}) {
  const taskId = String(id || '').trim();
  const summary = String(title || '').trim();
  if (!taskId || !summary) throw new Error('待办 ID 和标题不能为空');
  const args = ['task', '+update', '--as', 'user', '--task-id', taskId, '--summary', summary];
  if (description !== undefined) args.push('--description', String(description || ''));
  if (due && String(due).trim()) args.push('--due', String(due).trim());
  await lark.runLark(args);
  return { ok: true };
}

module.exports = { list, complete, create, update, _private: { parseTodo, nextPageToken, statusLabel } };
