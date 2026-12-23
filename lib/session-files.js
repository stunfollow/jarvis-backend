'use strict';
// 从会话消息的工具调用里提取「本次会话涉及的文件」。
// 只认绝对路径:相对路径在面板里没意义(点了不知道相对哪)。

const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'View', 'Create']);

function _pathOf(input) {
  if (!input || typeof input !== 'object') return null;
  const p = input.file_path || input.path || input.notebook_path || input.target_file;
  return typeof p === 'string' && p.startsWith('/') ? p : null;
}

function extractFiles(messages) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(messages)) return out;
  for (const m of messages) {
    if (!m || !Array.isArray(m.tools)) continue;
    for (const t of m.tools) {
      if (!t || !FILE_TOOLS.has(t.name)) continue;
      const p = _pathOf(t.input);
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({ path: p, name: p.split('/').pop(), tool: t.name, ts: m.ts || null });
    }
  }
  return out;
}

module.exports = { extractFiles };
