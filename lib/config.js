'use strict';
// 工作台配置:主人名字等用户级设置。
// 存于 ~/.myagents/config.json。

const fs = require('fs');
const path = require('path');
const os = require('os');
const { BASE, expandHome } = require('./paths');
const { atomicWriteJsonString } = require('./store');

function configFile() {
  return BASE + '/config.json';
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  atomicWriteJsonString(configFile(), JSON.stringify(cfg, null, 2));
}

// 主人名字(创建任务的默认署名);未设置时为 user
function getOwnerName() {
  return loadConfig().owner_name || 'user';
}

function setOwnerName(name) {
  const cfg = loadConfig();
  cfg.owner_name = name;
  saveConfig(cfg);
}

// 通用 get/set:支持后续任意配置项(api_token 等)
function get(key, fallback = undefined) {
  const cfg = loadConfig();
  return cfg[key] !== undefined ? cfg[key] : fallback;
}

function set(key, value) {
  const cfg = loadConfig();
  cfg[key] = value;
  saveConfig(cfg);
}

// ── Schema 校验(借鉴 dsh#7)──
// 每个 key 一条规则: { type, default, validate? }
// 写入时校验;不通过抛 Error。set 也支持 expectedRevision(防止并发覆盖)。
const SCHEMA = {
  owner_name: { type: 'string', default: 'user' },
  // 终端远端:是否复用 herdr(default)会话里注册的 SSH 机器
  reuse_herdr_machines: { type: 'boolean', default: true },
  _revision: { type: 'number', default: 0 }, // 内部修订号,每次成功 set 自增
  // ── ASR(语音识别)设置 ──
  asr_engine: { type: 'string', default: 'local' },        // 兼容旧配置:apple | local | cloud
  asr_model: { type: 'string', default: '' },              // 兼容旧配置:本地模型目录名
  // 实时转写:录音过程中用哪个引擎(apple | local)。空=回退 asr_engine。
  asr_realtime_engine: { type: 'string', default: '' },
  asr_realtime_model: { type: 'string', default: '' },     // 空=回退 asr_model / 自动选
  // 手动/完整转写:停止录音后点「转写」用哪个引擎(local | cloud)。空=回退 asr_engine。
  asr_transcribe_engine: { type: 'string', default: '' },
  asr_transcribe_model: { type: 'string', default: '' },   // 空=回退 asr_model / 自动选
  // 云端 ASR:只用于手动/完整转写(实时仍走本地)。默认硅基流动 Qwen3-ASR-1.7B。
  asr_cloud_base_url: { type: 'string', default: 'https://api.siliconflow.cn/v1' },
  asr_cloud_model: { type: 'string', default: 'Qwen/Qwen3-ASR-1.7B' },
  asr_cloud_api_key: { type: 'string', default: '' },       // 只存本地 config.json,不写源码
  asr_cloud_chunk_sec: { type: 'number', default: 25 },     // 每段上传时长上限
  asr_realtime: { type: 'boolean', default: true },        // 实时伪流式转写
  asr_speaker: { type: 'boolean', default: true },         // 说话人识别
  asr_diarizer: { type: 'string', default: 'voiceprint' },
  // 自动重写:开启后停止录音时自动跑一遍完整转写(相当于替用户点了卡片上的「转写」按钮)。
  // 默认关闭 —— 完整转写要几分钟,由用户决定什么时候跑更合适。
  asr_auto_transcribe: { type: 'boolean', default: false },
  asr_voiceprint: { type: 'boolean', default: true },      // 声纹识别(认出名字)
  asr_vp_threshold: { type: 'number', default: 0.65 },     // 声纹匹配阈值(0.65:远场误认更少)
};
function _validate(key, value) {
  const rule = SCHEMA[key];
  if (!rule) return value; // 未知 key 不强制(留给向后兼容/扩展)
  if (rule.type === 'string' && typeof value !== 'string') throw new Error(`配置 ${key} 应为 string,实际 ${typeof value}`);
  if (rule.type === 'boolean' && typeof value !== 'boolean') throw new Error(`配置 ${key} 应为 boolean,实际 ${typeof value}`);
  if (rule.type === 'number' && typeof value !== 'number') throw new Error(`配置 ${key} 应为 number,实际 ${typeof value}`);
  if (rule.validate) { const e = rule.validate(value); if (e) throw new Error(`配置 ${key} 校验失败: ${e}`); }
  return value;
}
function setValidated(key, value, { expectedRevision } = {}) {
  value = _validate(key, value);
  const cfg = loadConfig();
  if (expectedRevision !== undefined && (cfg._revision || 0) !== expectedRevision) {
    throw new Error(`配置并发冲突: ${key} expectedRevision=${expectedRevision} actual=${cfg._revision || 0}`);
  }
  cfg[key] = value;
  cfg._revision = (cfg._revision || 0) + 1;
  saveConfig(cfg);
  return cfg._revision;
}

// ── Voice 配置默认值(独立于现有 owner_name,避免破坏老用户配置) ──
const VOICE_DEFAULTS = {
  voice_tts_backend: 'avspeech',                       // avspeech | local | remote | webspeech
  voice_tts_local_path: path.join(os.homedir(), 'models', 'qwen3-tts-0.6b'),
  voice_tts_bin: '',                                   // 本地 qwentts 二进制路径(tts-server)
  voice_tts_remote_url: '',
  voice_tts_web_voice: '',                             // Web Speech 音色名(浏览器内置)
  voice_push_to_talk_key: 'Space',
};

// voice_* 字段读取时给默认值,setter 把 voice_* 写回并存根
function getVoice(key) {
  const def = VOICE_DEFAULTS[key];
  // 路径类配置支持 ~/ 相对存储,读取时展开(便于移植)
  const v = get(key, def);
  return typeof v === 'string' && (key.endsWith('_path') || key.endsWith('_bin')) ? expandHome(v) : v;
}
function setVoice(key, value) {
  if (!(key in VOICE_DEFAULTS)) throw new Error(`未知 voice 配置: ${key}`);
  set(key, value);
}

module.exports = {
  loadConfig,
  saveConfig,
  getOwnerName,
  setOwnerName,
  get,
  set,
  setValidated,
  getVoice,
  setVoice,
  VOICE_DEFAULTS,
  SCHEMA,
};
