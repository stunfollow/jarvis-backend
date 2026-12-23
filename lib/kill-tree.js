'use strict';
// 进程树拆除(借鉴 dsh subprocess 的 tree-scoped terminate)。
// worker 以 detached:true 启动,成为进程组组长;向整个进程组发信号可级联杀 MCP/shell 子孙,
// 避免留下孤儿。组不存在时退化为单进程杀。

function signalTree(pid, signal) {
  if (!pid) return;
  try { process.kill(-pid, signal); } catch {}
  try { process.kill(pid, signal); } catch {}
}

// 校验 PID 是否还活着(用来在延时 kill 前防止 PID recycling 误杀新进程)
// 返回 true 表示 PID 存在,不代表一定是我们当时记录的进程 — 仅用作 sanity check,
// 真正的"还是同一个进程"靠 worker 引用 + exitCode 双重判断
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

module.exports = { signalTree, pidAlive };
