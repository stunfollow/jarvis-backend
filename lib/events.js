'use strict';
// 全局事件流(§4.7):state/events.jsonl,append-only,是唯一真值(§4.9)。
// seq 全局单调递增,单进程内用内存计数器,启动时从文件末尾续号。
// 写者模型(§8.3):daemon 与 CLI 两个进程都会写;append 时用目录锁互斥,避免 seq 撞号。

const fs = require('fs');
const path = require('path');
const { files, ensureDirs } = require('./paths');
const { nowUtc } = require('./time');
const log = require('./log');

const SCHEMA_VERSION = 1;

class EventLog {
  constructor(eventsFile = files.events) {
    this.file = eventsFile;
    this.seq = 0;
    this.tailPos = 0; // 增量读游标(字节偏移);truncate/重写时 daemon 检测 inode 异常重置
    this.tailInode = null;
    this.listeners = []; // (event) => void,daemon SSE 用
  }

  // 每次 append 前同步文件 seq:从尾部向前找最近一条可解析事件(尾部可能有半行/损坏行)
  // — 读全文件在事件多时慢;不重同步则 CLI 与 daemon 各自续号会撞 seq。
  _resyncSeq() {
    if (!fs.existsSync(this.file)) return;
    try {
      const fd = fs.openSync(this.file, 'r');
      const stat = fs.fstatSync(fd);
      const size = stat.size;
      if (size <= 0) { fs.closeSync(fd); return; }
      // 读 16KB(大事件单行可能 >4KB)
      const buf = Buffer.alloc(Math.min(size, 16384));
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i].trim();
        if (!l) continue;
        try {
          const ev = JSON.parse(l);
          if (typeof ev.seq === 'number') {
            if (ev.seq > this.seq) this.seq = ev.seq;
            return;
          }
        } catch {}
      }
    } catch {
      // 损坏/读取失败跳过(append 仍会继续,仅 seq 可能不连续,load() 时会告警)
    }
  }

  // 跨进程互斥:CLI 与 daemon 都会 append 同一个 events.jsonl,
  // mkdir 是原子的,用它当锁(持锁期间 resync+write,确保 seq 不撞号)
  _acquireLock() {
    const lock = `${this.file}.lock`;
    for (let i = 0; i < 200; i++) {
      try { fs.mkdirSync(lock); return lock; } catch (e) {
        if (e.code !== 'EEXIST') return null;
        // 崩溃遗留的锁:5 秒后视为过期
        try {
          const s = fs.statSync(lock);
          if (Date.now() - s.mtimeMs > 5000) { fs.rmdirSync(lock); continue; }
        } catch {}
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } catch {}
      }
    }
    return null;
  }

  // 启动时续号 + 校验 seq 连续。返回缺失/越界告警列表。
  load() {
    ensureDirs();
    let prev = 0;
    let maxSeq = 0;
    const warnings = [];
    if (!fs.existsSync(this.file)) return warnings;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch (e) {
        warnings.push(`events.jsonl 第 ${prev + 1} 行损坏,跳过`);
        continue;
      }
      if (ev.seq !== prev + 1) {
        warnings.push(`seq 不连续:期望 ${prev + 1},实际 ${ev.seq}`);
      }
      prev = ev.seq;
      // 历史文件可能被截断/重建过,末尾 seq 不一定最大。
      // 续号必须取「全文件最大 seq」,否则新事件会拿到比旧事件更小的 seq,
      // 导致消息按 seq 排序时新消息跑到最前面(2026-11-07 WeChat 会话实测)。
      if (typeof ev.seq === 'number' && ev.seq > maxSeq) maxSeq = ev.seq;
    }
    this.seq = maxSeq;
    return warnings;
  }

  // 追加一条事件。payload 缺省为空对象。
  append(kind, actor, target, payload = {}) {
    const lock = this._acquireLock();
    let ev;
    try {
      this._resyncSeq();
      ev = {
        seq: ++this.seq,
        schema_version: SCHEMA_VERSION,
        ts: nowUtc(),
        kind,
        actor,
        target,
        payload,
      };
      // 同步落盘先于监听器派发,避免 daemon 崩溃时 SSE 已承诺但磁盘缺失
      fs.appendFileSync(this.file, JSON.stringify(ev) + '\n');
    } finally {
      if (lock) { try { fs.rmdirSync(lock); } catch {} }
    }
    for (const fn of this.listeners) fn(ev);
    return ev;
  }

  onEvent(fn) {
    this.listeners.push(fn);
  }

  // 读取最后 n 条事件(不扫全文件:从文件尾部读一块,足够覆盖 n 条)
  last(n = 50) {
    if (!fs.existsSync(this.file)) return [];
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      const size = fs.fstatSync(fd).size;
      if (!size) return [];
      const chunkSize = Math.min(size, Math.max(64 * 1024, n * 2048));
      const buf = Buffer.alloc(chunkSize);
      fs.readSync(fd, buf, 0, chunkSize, size - chunkSize);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      const out = [];
      for (const line of lines) {
        try { out.push(JSON.parse(line)); } catch { /* 第一行可能被截断 */ }
      }
      return out.slice(-n);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  }

  // 从开头 replay 全部事件(重启重建用)
  replay(handler) {
    if (!fs.existsSync(this.file)) return;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // 损坏行在 load() 已告警,这里跳过
      }
      handler(ev);
    }
  }

  // 尾部增量读:从 seq 之后的事件开始,供 SSE / tail 使用。
  // 增量游标:每次读 filePos 之后的新字节;文件被截断/替换(rare)时检测 inode 异常并重置。
  // 返回 { fromSeq, events }。
  tail(fromSeq = 0) {
    const events = [];
    if (!fs.existsSync(this.file)) return { fromSeq, events };
    let stat;
    try { stat = fs.statSync(this.file); } catch { return { fromSeq, events }; }
    const curInode = stat.ino;
    const curSize = stat.size;
    // inode 变化(文件被替换)→ 重置游标,从头扫
    if (this.tailInode !== null && curInode !== this.tailInode) this.tailPos = 0;
    if (this.tailInode === null) this.tailPos = 0;
    this.tailInode = curInode;
    if (curSize <= this.tailPos) return { fromSeq, events };
    const fd = fs.openSync(this.file, 'r');
    const chunkSize = curSize - this.tailPos;
    const buf = Buffer.alloc(chunkSize);
    fs.readSync(fd, buf, 0, chunkSize, this.tailPos);
    fs.closeSync(fd);
    this.tailPos = curSize;
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    // 文件末尾没有换行 = 最后一段可能是正在写的半行:先留到下次再解析。
    // 绝不回退到更早位置(以前用 line.length 回退,多字节会算错且半行会永久卡死 tail)。
    const rest = text.endsWith('\n') ? '' : lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.seq > fromSeq) events.push(ev);
      } catch {
        // 完整但损坏的行:跳过,不能阻塞后续所有事件
        log.warn(`events: 跳过损坏行 ${line.slice(0, 120)}`);
      }
    }
    this.tailPos = curSize - Buffer.byteLength(rest, 'utf8');
    return { fromSeq, events };
  }
}

// 便捷单例:整个 daemon / CLI 进程共用一个 EventLog
let _shared = null;
function shared() {
  if (!_shared) _shared = new EventLog();
  return _shared;
}

module.exports = { EventLog, shared, SCHEMA_VERSION };
