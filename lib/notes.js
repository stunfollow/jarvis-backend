'use strict';
// 记录模块(notes):4 个子类型 — meeting(会议录音+转录)/ quick_note(随录)/ text_note(随笔)/ file(文件上传)。
// 设计文档:RECORDS_MODULE_DESIGN.md
// 关键规则:不主动整理(用户点"+ 派活整理"才创建 task);录音文件给删除按钮(用户自己决定)。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const P = require('./paths');
const store = require('./store');
const { shared } = require('./events');
const { newNoteId, newTextNoteId } = require('./id');
const { nowUtc } = require('./time');
const events = shared();

function ensureNotesDirs() {
  fs.mkdirSync(P.meetingDir('__tmp'), { recursive: true });
  fs.rmSync(P.meetingDir('__tmp'), { recursive: true, force: true });
  fs.mkdirSync(P.quickNoteDir('__tmp'), { recursive: true });
  fs.rmSync(P.quickNoteDir('__tmp'), { recursive: true, force: true });
  fs.mkdirSync(P.textNoteDir('__tmp'), { recursive: true });
  fs.rmSync(P.textNoteDir('__tmp'), { recursive: true, force: true });
  fs.mkdirSync(P.fileDir('__tmp'), { recursive: true });
  fs.rmSync(P.fileDir('__tmp'), { recursive: true, force: true });
}
ensureNotesDirs();

// 全局索引(快速列表)
function readIndex() {
  try { return JSON.parse(fs.readFileSync(P.files.notesIndex, 'utf8')); }
  catch { return { meetings: [], quickNotes: [], textNotes: [], files: [] }; }
}
function writeIndex(idx) {
  fs.mkdirSync(path.dirname(P.files.notesIndex), { recursive: true });
  fs.writeFileSync(P.files.notesIndex, JSON.stringify(idx, null, 2));
}
function updateIndex(type, entry, remove = false) {
  const idx = readIndex();
  const listKey = type === 'meeting' ? 'meetings' : type === 'quick_note' ? 'quickNotes' : type === 'text_note' ? 'textNotes' : 'files';
  const arr = idx[listKey] || [];
  const i = arr.findIndex((e) => e.id === entry.id);
  if (remove) { if (i !== -1) arr.splice(i, 1); }
  else { if (i === -1) arr.unshift(entry); else arr[i] = entry; }
  idx[listKey] = arr;
  writeIndex(idx);
}
// 重建整个索引(daemon 启动时跑一次)。索引结构加了字段后,老条目不会自动带上,
// 重建一遍让卡片立刻能显示时长/转录状态,不用等每条记录被重新编辑。
function rebuildIndex() {
  const idx = { schema_version: 1, meetings: [], quickNotes: [], textNotes: [], files: [] };
  const scan = (dir, type, key) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const mp = path.join(dir, name, 'meta.json');
      if (!fs.existsSync(mp)) continue;
      try { idx[key].push(indexEntry(JSON.parse(fs.readFileSync(mp, 'utf8')))); } catch {}
    }
  };
  scan(path.join(P.notesRoot(), 'meetings'), 'meeting', 'meetings');
  scan(path.join(P.notesRoot(), 'quick-notes'), 'quick_note', 'quickNotes');
  scan(path.join(P.notesRoot(), 'text-notes'), 'text_note', 'textNotes');
  writeIndex(idx);
  return { meetings: idx.meetings.length, quickNotes: idx.quickNotes.length, textNotes: idx.textNotes.length };
}

// `xxx.m4a` → `xxx.wav`(同目录的录音引擎落盘文件)。给 has_recording 做兜底用。
function siblingWav(p) {
  return typeof p === 'string' && /\.m4a$/i.test(p) ? p.replace(/\.m4a$/i, '.wav') : null;
}

function indexEntry(meta) {
  // 索引只存轻量字段(避免大文件)
  // duration / has_transcript / ft 是列表卡片要用的 —— 之前索引里没有,导致卡片上
  // 「时长」和「已转录/未转录」永远显示不出来(前端读的是索引,不是 meta)。
  const p = meta.paths || {};
  return {
    id: meta.id, type: meta.type, title: meta.title, created_at: meta.created_at,
    updated_at: meta.updated_at || meta.created_at,
    tags: meta.tags || [], status: meta.status || 'raw',
    duration: meta.duration || 0,
    preview: meta.preview || '',
    has_transcript: !!(p.transcript && fs.existsSync(p.transcript)),
    // 会议存 paths.recording,语音随手记存 paths.audio —— 两个都要看。
    // 再兜一层:录音引擎被强杀时 finalize() 没跑,m4a 不存在、只剩没 finalize 的 .wav
    // (头部长度字段是 0,但音频数据完整)。daemon 的 live/stop 会把它救成 m4a;
    // 索引这边先认 .wav,卡片上的「转写」按钮才不会凭空消失。
    has_recording: [p.recording, p.audio, siblingWav(p.recording), siblingWav(p.audio)]
      .some((x) => x && fs.existsSync(x)),
    subtype: meta.subtype || null,   // 卡片 meta 行要显示(之前读的是 undefined)
    ft: meta.ft || null,
  };
}

// ── 会议记录 ──
// 与会人:我方一栏 + 与会方若干组织(每组织挂人名)。
//   { ours: ["我方甲"], theirs: [{ org: "示例单位", people: ["张三"] }] }
// 老记录没有这个字段 → 读取处一律用 normalizeAttendees() 兜底,不要假设它存在。
function normalizeAttendees(a) {
  const src = a && typeof a === 'object' ? a : {};
  const ours = Array.isArray(src.ours) ? src.ours.filter((x) => typeof x === 'string' && x.trim()) : [];
  const theirs = Array.isArray(src.theirs)
    ? src.theirs
        .map((t) => ({
          org: typeof t?.org === 'string' ? t.org.trim() : '',
          people: Array.isArray(t?.people) ? t.people.filter((x) => typeof x === 'string' && x.trim()) : [],
        }))
        .filter((t) => t.org || t.people.length)
    : [];
  return { ours, theirs };
}
// 与会总人数。用途:手动转录时算「说话人人数上限」(= 人数 + 1 余量)。
// 名单为空时返回 0 → 调用方不要传人数上限,保持引擎默认行为。
function attendeeCount(meta) {
  const a = normalizeAttendees(meta && meta.attendees);
  return a.ours.length + a.theirs.reduce((n, t) => n + t.people.length, 0);
}

function createMeeting({ title, duration = 0, transcript = '', recordingPath = null }) {
  const id = newNoteId('meeting');
  const now = nowUtc();
  fs.mkdirSync(P.meetingDir(id), { recursive: true });
  const meta = {
    id, type: 'meeting', title: title || '会议 ' + id,
    duration, created_at: now, tags: [], status: 'raw',
    organized: null,
    attendees: { ours: [], theirs: [] },
    paths: { transcript: null, recording: null },
  };
  // 转录文本
  if (transcript) {
    const tPath = path.join(P.meetingDir(id), 'transcript.txt');
    fs.writeFileSync(tPath, transcript);
    meta.paths.transcript = tPath;
  }
  // 录音文件(由调用方在创建后用 saveMeetingAudio 存)
  if (recordingPath) meta.paths.recording = recordingPath;
  fs.writeFileSync(path.join(P.meetingDir(id), 'meta.json'), JSON.stringify(meta, null, 2));
  updateIndex('meeting', indexEntry(meta));
  events.append('note_created', 'ronnie', id, { type: 'meeting', title: meta.title });
  return meta;
}
function saveMeetingAudio(meetingId, audioBuffer) {
  // 存录音 m4a(原字节,前端 MediaRecorder 录 webm 也直接存为 .m4a 命名,内容按原文件)
  const dir = P.meetingDir(meetingId);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'recording.m4a');
  fs.writeFileSync(p, audioBuffer);
  const meta = readMeeting(meetingId);
  if (meta) {
    meta.paths.recording = p;
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  }
  return p;
}
function deleteMeetingAudio(meetingId) {
  // 只删录音,不删整条记录(按用户要求:录音文件给删除按钮)
  const meta = readMeeting(meetingId);
  if (!meta) return false;
  const p = meta.paths && meta.paths.recording;
  if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
  if (meta) {
    meta.paths.recording = null;
    fs.writeFileSync(path.join(P.meetingDir(meetingId), 'meta.json'), JSON.stringify(meta, null, 2));
  }
  return true;
}
function readMeeting(id) {
  const p = path.join(P.meetingDir(id), 'meta.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function listMeetings() { return readIndex().meetings || []; }
function deleteMeeting(id) {
  const dir = P.meetingDir(id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  updateIndex('meeting', { id }, true);
  events.append('note_deleted', 'ronnie', id, { type: 'meeting' });
  return true;
}
function updateMeetingMeta(id, patch) {
  const meta = readMeeting(id);
  if (!meta) return null;
  Object.assign(meta, patch);
  if (patch.transcript !== undefined && patch.transcript !== null) {
    const tPath = path.join(P.meetingDir(id), 'transcript.txt');
    fs.writeFileSync(tPath, patch.transcript);
    meta.paths.transcript = tPath;
  }
  meta.tags = patch.tags || meta.tags;
  // 与会人落盘前归一化:前端可能传半成品(空字符串人名、缺 org),存进去以后就洗不干净了
  if (patch.attendees !== undefined) meta.attendees = normalizeAttendees(patch.attendees);
  fs.writeFileSync(path.join(P.meetingDir(id), 'meta.json'), JSON.stringify(meta, null, 2));
  updateIndex('meeting', indexEntry(meta));
  return meta;
}

// ── 随手记 ──
function createQuickNote({ type, content, title = '' }) {
  // type: 'text' | 'voice' | 'url' | 'file_ref'
  const id = newNoteId('note');
  const now = nowUtc();
  const dir = P.quickNoteDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    id, type: 'quick_note', subtype: type,
    title: title || (type === 'url' ? (typeof content === 'string' ? content.slice(0, 60) : '链接') : (type === 'text' ? String(content).slice(0, 30) : type)),
    created_at: now, tags: [], status: 'raw', organized: null,
    paths: {},
  };
  if (type === 'text') {
    fs.writeFileSync(path.join(dir, 'content.txt'), content);
    meta.paths.text = path.join(dir, 'content.txt');
  } else if (type === 'voice') {
    // content: { audio: base64 字符串 或 Buffer, transcript: string }
    if (content.audio) {
      const a = path.join(dir, 'recording.m4a');
      const buf = typeof content.audio === 'string' && /^[A-Za-z0-9+/=]+$/.test(content.audio)
        ? Buffer.from(content.audio, 'base64')
        : (Buffer.isBuffer(content.audio) ? content.audio : Buffer.from(content.audio));
      fs.writeFileSync(a, buf);
      meta.paths.audio = a;
    }
    if (content.transcript) {
      const t = path.join(dir, 'transcript.txt');
      fs.writeFileSync(t, content.transcript);
      meta.paths.transcript = t;
    }
  } else if (type === 'url') {
    fs.writeFileSync(path.join(dir, 'content.url.txt'), String(content));
    meta.paths.url = path.join(dir, 'content.url.txt');
  } else if (type === 'file_ref') {
    // content: { fileId: 'file-xxx' } — 软链,Agent 整理时读
    meta.paths.fileRef = content.fileId;
  }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  updateIndex('quick_note', indexEntry({ ...meta, type: 'quick_note' }));
  events.append('note_created', 'ronnie', id, { type: 'quick_note', subtype: type });
  return meta;
}
function readQuickNote(id) {
  const p = path.join(P.quickNoteDir(id), 'meta.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function listQuickNotes() { return readIndex().quickNotes || []; }
function deleteQuickNote(id) {
  const dir = P.quickNoteDir(id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  updateIndex('quick_note', { id }, true);
  events.append('note_deleted', 'ronnie', id, { type: 'quick_note' });
  return true;
}

// ── 随笔(text note) ──
// 纯文字,首行即标题(兼容旧 Note App 的写法);正文存 note.md,不进 Obsidian。
function textNoteTitle(content, fallback = '随笔') {
  const first = String(content || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  return (first || fallback).slice(0, 60);
}
function textNotePreview(content) {
  // 首行已经是标题,预览从第二行开始,避免列表里标题重复一遍
  const lines = String(content || '').split('\n');
  const first = lines.findIndex((l) => l.trim());
  const rest = first >= 0 ? lines.slice(first + 1).join(' ').trim() : '';
  const text = rest || (first >= 0 ? lines[first].trim() : '');
  return text.replace(/\s+/g, ' ').slice(0, 200);
}
function createTextNote({ title, content, createdAt = null, importedFrom = null }) {
  const id = newTextNoteId();
  const dir = P.textNoteDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const body = String(content || '').replace(/\r\n/g, '\n');
  const cleanTitle = String(title || '').trim().slice(0, 60) || textNoteTitle(body);
  const now = createdAt || nowUtc();
  const contentPath = path.join(dir, 'note.md');
  fs.writeFileSync(contentPath, body.endsWith('\n') || !body ? body : body + '\n');
  const meta = {
    id, type: 'text_note', title: cleanTitle,
    created_at: now, updated_at: now, tags: [], status: 'raw', organized: null,
    paths: { text: contentPath },
    preview: textNotePreview(body),
  };
  if (importedFrom) meta.imported_from = importedFrom;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  updateIndex('text_note', indexEntry(meta));
  events.append('note_created', 'ronnie', id, {
    type: 'text_note', title: cleanTitle, ...(importedFrom ? { imported_from: importedFrom } : {}),
  });
  return meta;
}
function readTextNote(id) {
  const p = path.join(P.textNoteDir(id), 'meta.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function listTextNotes() { return readIndex().textNotes || []; }
function updateTextNote(id, patch) {
  const m = readTextNote(id);
  if (!m) return null;
  if (patch.content !== undefined) {
    const body = String(patch.content || '').replace(/\r\n/g, '\n');
    const p = path.join(P.textNoteDir(id), 'note.md');
    fs.writeFileSync(p, body.endsWith('\n') || !body ? body : body + '\n');
    m.paths = { ...(m.paths || {}), text: p };
    m.preview = textNotePreview(body);
    // 单文本框编辑时标题跟随首行;显式传 title 则以 title 为准
    if (patch.title === undefined) m.title = textNoteTitle(body, m.title);
  }
  if (patch.title !== undefined) m.title = String(patch.title).trim().slice(0, 60) || m.title;
  if (patch.tags !== undefined) m.tags = patch.tags;
  if (patch.status !== undefined) m.status = patch.status;
  if (patch.organized !== undefined) m.organized = patch.organized;
  m.updated_at = nowUtc();
  fs.writeFileSync(path.join(P.textNoteDir(id), 'meta.json'), JSON.stringify(m, null, 2));
  updateIndex('text_note', indexEntry(m));
  return m;
}
function deleteTextNote(id) {
  const dir = P.textNoteDir(id);
  if (!fs.existsSync(dir)) return false;
  // 用户自己写的内容,删除只移进废纸篓,可恢复
  const trash = path.join(os.homedir(), '.Trash');
  fs.mkdirSync(trash, { recursive: true });
  const dest = path.join(trash, `text-note-${id}-${Date.now()}`);
  try {
    fs.renameSync(dir, dest);
  } catch {
    fs.cpSync(dir, dest, { recursive: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  updateIndex('text_note', { id }, true);
  events.append('note_deleted', 'ronnie', id, { type: 'text_note' });
  return true;
}

// ── 文件 ──
function createFile({ originalName, mime, size, buffer }) {
  const id = newNoteId('file');
  const now = nowUtc();
  const dir = P.fileDir(id);
  fs.mkdirSync(dir, { recursive: true });
  // 安全文件名(去掉路径分隔符)
  const safeName = path.basename(String(originalName).replace(/[\\/]/g, '_'));
  const stored = path.join(dir, safeName);
  fs.writeFileSync(stored, buffer);
  // 按扩展名生成可读副本(md/txt),供 Agent 整理时阅读
  const parsed = parseToReadable(safeName, buffer, dir);
  const meta = {
    id, type: 'file', title: safeName, original_name: safeName, mime: mime || 'application/octet-stream',
    size, created_at: now, tags: [], status: 'raw', organized: null,
    paths: { file: stored, parsed: parsed ? parsed.path : null },
    parseable: !!parsed,
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  updateIndex('file', indexEntry(meta));
  events.append('note_created', 'ronnie', id, { type: 'file', name: safeName, size });
  return meta;
}
// 按扩展名把文件转成可读副本(md/txt),供 Agent 整理时阅读(同步实现)
function parseToReadable(fileName, buffer, dir) {
  const ext = path.extname(fileName).toLowerCase();
  const base = path.basename(fileName, ext);
  try {
    if (ext === '.html' || ext === '.htm') {
      // HTML → md(turndown)
      const turndown = require('turndown');
      const td = new turndown();
      const md = td.turndown(buffer.toString('utf8'));
      const p = path.join(dir, base + '.md');
      fs.writeFileSync(p, md);
      return { path: p };
    }
    if (ext === '.md' || ext === '.txt' || ext === '.json' || ext === '.csv' || ext === '.tsv' || ext === '.log' || ext === '.xml' || ext === '.yml' || ext === '.yaml') {
      // 原生文本,Agent 直接读原文件即可(不需要副本)
      return { path: path.join(dir, fileName) };
    }
    if (ext === '.docx') {
      // Word → md(mammoth,同步子进程跑保证不阻塞 daemon)
      const { execFileSync } = require('child_process');
      const script = `
        const mammoth = require(${JSON.stringify(path.join(__dirname, '..', 'node_modules', 'mammoth'))});
        mammoth.extractRawText({ path: ${JSON.stringify(path.join(dir, fileName))} })
          .then(r => process.stdout.write(r.value))
          .catch(e => process.exit(1));
      `;
      const md = execFileSync(process.execPath, ['-e', script], { timeout: 10000 }).toString();
      if (md) {
        const p = path.join(dir, base + '.md');
        fs.writeFileSync(p, md);
        return { path: p };
      }
    }
    if (ext === '.pdf') {
      // PDF → txt(pdf-parse,同步子进程)
      const { execFileSync } = require('child_process');
      const script = `
        const pdf = require(${JSON.stringify(path.join(__dirname, '..', 'node_modules', 'pdf-parse'))});
        pdf(${JSON.stringify(path.join(dir, fileName))}).then(d => process.stdout.write(d.text)).catch(e => process.exit(1));
      `;
      const txt = execFileSync(process.execPath, ['-e', script], { timeout: 20000 }).toString();
      if (txt) {
        const p = path.join(dir, base + '.txt');
        fs.writeFileSync(p, txt);
        return { path: p };
      }
    }
    if (ext === '.xlsx' || ext === '.xls') {
      // Excel → csv(xlsx,同步子进程)
      const { execFileSync } = require('child_process');
      const script = `
        const XLSX = require(${JSON.stringify(path.join(__dirname, '..', 'node_modules', 'xlsx'))});
        const wb = XLSX.readFile(${JSON.stringify(path.join(dir, fileName))});
        const ws = wb.Sheets[wb.SheetNames[0]];
        process.stdout.write(XLSX.utils.sheet_to_csv(ws));
      `;
      const csv = execFileSync(process.execPath, ['-e', script], { timeout: 10000 }).toString();
      if (csv) {
        const p = path.join(dir, base + '.csv');
        fs.writeFileSync(p, csv);
        return { path: p };
      }
    }
    if (ext === '.pptx' || ext === '.ppt') {
      // PPT → txt(基础提取:读 pptx 的 XML 文本;ppt 老格式跳过)
      if (ext === '.pptx') {
        const { execFileSync } = require('child_process');
        const script = `
          const fs = require('fs');
          const cp = require('child_process');
          const file = ${JSON.stringify(path.join(dir, fileName))};
          // 用 unzip 解 pptx 拿 slide XML
          const path = require('path');
          const os = require('os');
          const tmp = path.join(os.tmpdir(), 'pptx-' + Date.now());
          fs.mkdirSync(tmp, { recursive: true });
          cp.execFileSync('/usr/bin/unzip', ['-o', '-q', file, '-d', tmp], { timeout: 5000 });
          const slides = fs.readdirSync(path.join(tmp, 'ppt', 'slides')).filter(f => f.endsWith('.xml')).sort();
          let txt = '';
          for (const s of slides) {
            const xml = fs.readFileSync(path.join(tmp, 'ppt', 'slides', s), 'utf8');
            const texts = [...xml.matchAll(/<a:t>([^<]*)<\\/a:t>/g)].map(m => m[1]);
            if (texts.length) txt += '[' + s + ']\\n' + texts.join(' ') + '\\n\\n';
          }
          fs.rmSync(tmp, { recursive: true, force: true });
          process.stdout.write(txt);
        `;
        const txt = execFileSync(process.execPath, ['-e', script], { timeout: 10000 }).toString();
        if (txt) {
          const p = path.join(dir, base + '.txt');
          fs.writeFileSync(p, txt);
          return { path: p };
        }
      }
    }
    return null; // 其他格式(image/audio/video/未知)不解析,Agent 读原文件
  } catch (e) { return null; }
}
function readFile(id) {
  const p = path.join(P.fileDir(id), 'meta.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function listFiles() { return readIndex().files || []; }
function deleteFile(id) {
  const dir = P.fileDir(id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  updateIndex('file', { id }, true);
  events.append('note_deleted', 'ronnie', id, { type: 'file' });
  return true;
}

// 更新随手记 meta(合并 patch)
function updateQuickNoteMeta(id, patch) {
  const m = readQuickNote(id);
  if (!m) return null;
  Object.assign(m, patch);
  fs.writeFileSync(path.join(P.quickNoteDir(id), 'meta.json'), JSON.stringify(m, null, 2));
  updateIndex('quick_note', indexEntry(m));
  return m;
}
// 更新文件 meta(合并 patch)
function updateFileMeta(id, patch) {
  const m = readFile(id);
  if (!m) return null;
  Object.assign(m, patch);
  fs.writeFileSync(path.join(P.fileDir(id), 'meta.json'), JSON.stringify(m, null, 2));
  updateIndex('file', indexEntry(m));
  return m;
}

// 按 task_id 查关联记录(遍历目录读完整 meta,因为 index 只存轻量字段不含 organized)
function findByTaskId(taskId) {
  const found = [];
  for (const type of ['meetings', 'quick-notes', 'text-notes', 'files']) {
    const base = path.join(P.notesRoot(), type);
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
      const metaPath = path.join(base, name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (m.organized && m.organized.task_id === taskId) {
          const kind = type === 'meetings' ? 'meeting'
            : type === 'quick-notes' ? 'quick_note'
            : type === 'text-notes' ? 'text_note' : 'file';
          found.push({ type: kind, ...m });
        }
      } catch {}
    }
  }
  return found;
}

// ── 通用列表(供前端一次拉)──
function listAll() {
  return { meetings: listMeetings(), quickNotes: listQuickNotes(), textNotes: listTextNotes(), files: listFiles() };
}

module.exports = {
  createMeeting, readMeeting, listMeetings, updateMeetingMeta, deleteMeeting,
  normalizeAttendees, attendeeCount,
  saveMeetingAudio, deleteMeetingAudio,
  createQuickNote, readQuickNote, listQuickNotes, deleteQuickNote, updateQuickNoteMeta,
  createTextNote, readTextNote, listTextNotes, updateTextNote, deleteTextNote,
  rebuildIndex,
  createFile, readFile, listFiles, deleteFile, updateFileMeta,
  findByTaskId,
  listAll,
};
