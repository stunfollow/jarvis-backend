'use strict';
// 时区约定(§4.7):
// - 存储:全部 UTC ISO8601 带 Z 后缀,用 new Date().toISOString()
// - 展示:Asia/Shanghai (UTC+8 / CST)

function nowUtc() {
  return new Date().toISOString();
}

// UTC ISO 字符串 → CST 展示文本,如 "2026-08-15 18:30"
function toCst(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  const opts = { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };
  const parts = new Intl.DateTimeFormat('zh-CN', opts).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

module.exports = { nowUtc, toCst };
