'use strict';
// 公司任务 API 客户端:登录 / 任务读写;密码只走 macOS 钥匙串。
// 服务器地址与账号由调用方(daemon)从 config.json 传入。

const { execFileSync } = require('child_process');

const KEYCHAIN_SERVICE = 'com.agentworkbench.app';
const KEYCHAIN_ACCOUNT = 'company-password';

function keychainSet(password) {
  execFileSync('security', ['add-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', password, '-U'], { stdio: 'ignore' });
}
function keychainGet() {
  try {
    return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}
function keychainDelete() {
  try { execFileSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT], { stdio: 'ignore' }); } catch {}
}

function normalizeBase(base) {
  return String(base || '').trim().replace(/\/+$/, '');
}

const session = { base: '', username: '', password: '', token: '' };

function configure({ base, username, password } = {}) {
  session.base = normalizeBase(base);
  session.username = String(username || '').trim();
  if (password !== undefined) session.password = String(password || '');
  session.token = '';
}

function resetSession() {
  session.token = '';
}

function mapTask(raw) {
  if (!raw) return null;
  const source = raw.source || '';
  const id = raw._id || raw.id || '';
  return {
    key: `${source}:${id}`,
    id,
    source,
    sourceId: raw.source_id || raw.sourceId || id,
    title: raw.title || '',
    description: raw.description || '',
    priority: raw.priority || 'medium',
    status: raw.status || '待开始',
    module: raw.module || '',
    groupName: raw.group_name || raw.groupName || null,
    projectName: raw.project_name || raw.projectName || null,
    assignee: raw.assignee || '',
    dueDate: raw.due_date || raw.dueDate || null,
    moduleNumber: raw.module_number || raw.moduleNumber || null,
  };
}

function timeoutSignal(ms = 10000) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

async function login() {
  if (!session.base) throw new Error('未配置公司任务服务器地址');
  if (!session.username || !session.password) throw new Error('未配置公司任务账号或密码');
  let r;
  try {
    r = await fetch(`${session.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: session.username, password: session.password, rememberMe: true }),
      signal: timeoutSignal(),
    });
  } catch (e) {
    throw new Error(`连接服务器失败:${e.message}`);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(j.error || j.message || '登录失败(账号或密码错误)');
  session.token = j.token;
}

async function request(method, path, body) {
  if (!session.base) throw new Error('未配置公司任务服务器地址');
  let lastAuthError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!session.token) await login();
    let r;
    try {
      r = await fetch(`${session.base}${path}`, {
        method,
        headers: {
          ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: timeoutSignal(),
      });
    } catch (e) {
      throw new Error(`连接服务器失败:${e.message}`);
    }
    if ((r.status === 401 || r.status === 403) && attempt === 0) {
      session.token = '';
      lastAuthError = new Error('登录已失效,已重新登录一次仍失败');
      continue;
    }
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error || j.message || `HTTP ${r.status}`);
    }
    if (r.status === 204) return null;
    // 200 但不是 JSON(登录页/网关错误页/超时半截)不能当成空数据,否则界面会显示"没有任务"
    try {
      return await r.json();
    } catch {
      throw new Error('公司任务接口返回了非 JSON 响应');
    }
  }
  throw lastAuthError || new Error('认证失败');
}

async function fetchAll() {
  const tasks = (await request('GET', '/api/tasks')) || [];
  const items = (Array.isArray(tasks) ? tasks : []).map(mapTask).filter(Boolean);
  const meta = { sources: [], modules: [], assignees: [] };
  await Promise.all([
    request('GET', '/api/sources').then((v) => { if (Array.isArray(v)) meta.sources = v; }).catch(() => {}),
    request('GET', '/api/modules').then((v) => { if (Array.isArray(v)) meta.modules = v; }).catch(() => {}),
    request('GET', '/api/assignees').then((v) => { if (Array.isArray(v)) meta.assignees = v; }).catch(() => {}),
  ]);
  if (!meta.sources.length) meta.sources = [...new Set(items.map((t) => t.source).filter(Boolean))];
  if (!meta.assignees.length) meta.assignees = [...new Set(items.map((t) => t.assignee).filter(Boolean))];
  items.sort((a, b) => {
    if (a.dueDate && b.dueDate) return a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0;
    if (a.dueDate) return -1;
    if (b.dueDate) return 1;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });
  return { items, meta };
}

function createPayload(input = {}) {
  const source = String(input.source || '');
  if (!source) throw new Error('缺少来源(source)');
  const title = String(input.title || '').trim();
  if (!title) throw new Error('任务标题不能为空');
  const payload = {
    source,
    title,
    description: input.description || '',
    dueDate: input.dueDate || null,
    status: input.status || '进行中',
    priority: input.priority || 'medium',
  };
  if (input.groupName) payload.groupName = input.groupName;
  if (source === 'Todolist_System') {
    const project = input.projectName || input.module;
    if (project) payload.projectName = project;
    const person = input.person || input.assignee;
    if (person) payload.person = person;
  } else if (input.assignee) {
    payload.assignee = input.assignee;
  }
  return payload;
}

async function createTask(input) {
  const raw = await request('POST', '/api/tasks', createPayload(input));
  return mapTask(raw);
}

async function updateTask(source, id, update = {}) {
  const enc = encodeURIComponent;
  const payload = {
    title: update.title,
    description: update.description,
    priority: update.priority,
    module: update.module,
    assignee: update.assignee,
    status: update.status,
    dueDate: update.dueDate,
    groupName: update.groupName,
  };
  const raw = await request('PUT', `/api/tasks/${enc(source)}/${enc(id)}`, payload);
  return mapTask(raw);
}

async function deleteTask(source, id) {
  const enc = encodeURIComponent;
  await request('DELETE', `/api/tasks/${enc(source)}/${enc(id)}`);
  return { ok: true };
}

async function testLogin() {
  await login();
  return true;
}

module.exports = {
  testLogin,
  configure,
  resetSession,
  keychainSet,
  keychainGet,
  keychainDelete,
  normalizeBase,
  fetchAll,
  createTask,
  updateTask,
  deleteTask,
  _private: { mapTask, createPayload, session },
};
