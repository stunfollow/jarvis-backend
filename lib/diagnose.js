'use strict';
// 进程失败诊断归一:固定类别 + 阶段 + 进程事实,绝不把原始 stderr 泄进日志。
// 借鉴 dsh subagent 的 "safe-diagnostic" 模式:第三方 CLI 的失败一律归一成稳定类别,
// 原始输出只在内部用于归类,不进入日志文本。

const CATEGORIES = {
  SPAWN: 'spawn_error',    // 起进程失败(二进制不存在/路径错/无权限)
  CRASH: 'exit_nonzero',   // 退出码非 0
  KILLED: 'killed',        // 被信号终止(手动取消/外部杀掉)
  TIMEOUT: 'timeout',      // 失联/长时间无输出
  NO_OUTPUT: 'no_output',  // 正常退出但没产出内容
  PERMISSION: 'permission', // 权限类失败(从 stderr 特征归类,不进日志)
  SUCCESS: 'success',      // 正常完成
};

function sigName(signal) {
  if (!signal) return null;
  return String(signal).replace(/^SIG/, '');
}

// 归一化失败:返回 { category, stage, code, signal }(绝不含 stderr 原文)
// phase: 'start' | 'run' | 'stop'
function diagnose({ phase, code, signal, stderrSample, stdoutLen }) {
  const d = { stage: phase, code: code !== undefined && code !== null ? code : null, signal: sigName(signal) };
  if (signal) {
    d.category = CATEGORIES.KILLED;
  } else if (code !== null && code !== 0) {
    d.category = CATEGORIES.CRASH;
    // 权限特征:仅用于归类,不写入任何日志/事件文本
    const s = String(stderrSample || '').toLowerCase();
    if (s.includes('permission denied') || s.includes('denied') || s.includes('eacces') || s.includes('not permitted')) {
      d.category = CATEGORIES.PERMISSION;
    }
  } else if (code === 0) {
    d.category = (stdoutLen || 0) > 0 ? CATEGORIES.SUCCESS : CATEGORIES.NO_OUTPUT;
  } else if (phase === 'start') {
    // 起进程阶段无退出码且无信号:spawn 失败(二进制不存在/路径错)
    d.category = CATEGORIES.SPAWN;
  } else {
    // code 为 null 且无信号:进程没正常退出就失联
    d.category = CATEGORIES.TIMEOUT;
  }
  return d;
}

// 一条安全的日志/事件行:只有类别 + 阶段 + 退出事实,绝无 stderr 原文
function safeLog(d, extra = '') {
  const parts = [`category=${d.category}`, `stage=${d.stage}`];
  if (d.code !== null) parts.push(`code=${d.code}`);
  if (d.signal) parts.push(`signal=${d.signal}`);
  if (extra) parts.push(extra);
  return parts.join(' ');
}

module.exports = { CATEGORIES, diagnose, safeLog };
