'use strict';
// 日志:logs/YYYY-MM-DD.log,行内时间戳用 CST(§4.7 时区约定)。

const fs = require('fs');
const path = require('path');
const { dirs } = require('./paths');

function logFile() {
  const d = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return path.join(dirs.logs, d.replace(/\//g, '-') + '.log');
}

function ts() {
  const d = new Date();
  const opts = { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  const p = new Intl.DateTimeFormat('zh-CN', opts).formatToParts(d);
  const g = (t) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

function write(level, msg) {
  try {
    fs.mkdirSync(dirs.logs, { recursive: true });
    fs.appendFileSync(logFile(), `${ts()} [${level}] ${msg}\n`);
  } catch {
    // 日志失败不致命
  }
}

module.exports = {
  info: (m) => write('INFO', m),
  warn: (m) => write('WARN', m),
  error: (m) => write('ERROR', m),
};
