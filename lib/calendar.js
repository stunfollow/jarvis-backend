'use strict';
// 飞书日历:主日历、区间事件(instance_view,单段 <40 天需拆分)、详情、新建。

const lark = require('./lark');

const MAX_RANGE_DAYS = 39;
let primaryId = '';

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function primaryCalendar() {
  if (primaryId) return primaryId;
  const d = await lark.runLark(['calendar', 'calendars', 'primary', '--as', 'user']);
  const id = d && d.calendars && d.calendars[0] && d.calendars[0].calendar && d.calendars[0].calendar.calendar_id;
  if (!id) throw new Error('没有找到主日历');
  primaryId = id;
  return id;
}

function resetPrimary() { primaryId = ''; }

// start/end:'YYYY-MM-DD'(end 不含);返回 [[Date, Date], ...],每段 <= maxDays
function splitRange(start, end, maxDays = MAX_RANGE_DAYS) {
  const out = [];
  let cursor = new Date(`${start}T00:00:00`);
  const endAt = new Date(`${end}T00:00:00`);
  if (!(cursor < endAt)) return out;
  const step = Math.max(1, maxDays);
  while (cursor < endAt) {
    const next = new Date(cursor);
    next.setDate(next.getDate() + step);
    const chunkEnd = next < endAt ? next : endAt;
    out.push([new Date(cursor), new Date(chunkEnd)]);
    cursor = new Date(chunkEnd);
  }
  return out;
}

function parseEventTime(value) {
  if (!value || typeof value !== 'object') return { at: null, day: '' };
  if (value.timestamp !== undefined && value.timestamp !== null && value.timestamp !== '') {
    const seconds = Number(value.timestamp);
    if (Number.isFinite(seconds)) {
      const d = new Date(seconds * 1000);
      return { at: d, day: dayKey(d) };
    }
  }
  if (typeof value.date === 'string' && value.date) return { at: null, day: value.date };
  return { at: null, day: '' };
}

function hhmm(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function parseEvent(item) {
  if (!item || !item.event_id) return null;
  const s = parseEventTime(item.start_time);
  const e = parseEventTime(item.end_time);
  if (!s.day) return null;
  const allDay = !s.at;
  return {
    id: item.event_id,
    title: item.summary || '未命名日程',
    date: s.day,
    endDate: e.day || s.day,
    start: s.at ? hhmm(s.at) : '',
    end: e.at ? hhmm(e.at) : '',
    allDay,
    location: (item.location && (item.location.name || item.location.address)) || '',
    description: item.description || '',
    appLink: item.app_link || '',
    attendees: [],
  };
}

async function events(start, end) {
  const calendarId = await primaryCalendar();
  const ranges = splitRange(start, end);
  if (!ranges.length) return [];
  const pages = await Promise.all(ranges.map(([a, b]) => lark.runLark(
    ['calendar', 'events', 'instance_view', '--as', 'user'],
    {
      calendar_id: calendarId,
      start_time: String(Math.floor(a.getTime() / 1000)),
      end_time: String(Math.floor(b.getTime() / 1000)),
    },
  )));
  const seen = new Set();
  const out = [];
  for (const data of pages) {
    for (const item of (data && data.items) || []) {
      const ev = parseEvent(item);
      if (!ev) continue;
      const key = `${ev.id}|${ev.date}|${ev.start}|${ev.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ev);
    }
  }
  out.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  });
  return out;
}

async function detail(eventId) {
  const calendarId = await primaryCalendar();
  const data = await lark.runLark(
    ['calendar', 'events', 'get', '--as', 'user'],
    { calendar_id: calendarId, event_id: eventId, need_attendee: true },
  );
  const ev = (data && data.event) || {};
  const loc = ev.location || {};
  const location = (loc.name && String(loc.name).trim()) || (loc.address && String(loc.address).trim()) || '';
  const attendees = (ev.attendees || [])
    .map((a) => a && a.display_name)
    .filter((n) => n && String(n).trim());
  return { location, attendees };
}

async function create({ title, start, end, description } = {}) {
  const summary = String(title || '').trim();
  if (!summary || !start || !end) throw new Error('日程标题和时间不能为空');
  const args = ['calendar', '+create', '--as', 'user', '--summary', summary, '--start', String(start), '--end', String(end)];
  if (description && String(description).trim()) args.push('--description', String(description).trim());
  await lark.runLark(args);
  return { ok: true };
}

module.exports = { events, detail, create, resetPrimary, _private: { splitRange, parseEvent, dayKey } };
