'use strict';
// §4.5 交付协议解析:从 assistant 文本提取 `## Result` / `## Milestone` JSON 块。

// 提取最后一个 ## Result 块,返回解析后的对象;没有或解析失败返回 null。
function extractResult(text) {
  const block = extractBlock(text, '## Result');
  if (!block) return null;
  try {
    return JSON.parse(block);
  } catch {
    return null;
  }
}

// 提取最后一个 ## Milestone 块(§4.6)
function extractMilestone(text) {
  const block = extractBlock(text, '## Milestone');
  if (!block) return null;
  try {
    return JSON.parse(block);
  } catch {
    return null;
  }
}

function extractBlock(text, marker) {
  if (!text || typeof text !== 'string') return null;
  // 遍历所有 marker 位置(从后往前),取后面能解析成合法 JSON 的块。
  // 规避内容正文/JSON 字符串里恰好出现 "## Result" 这类文本的情况。
  const positions = [];
  let i = 0;
  while ((i = text.indexOf(marker, i)) !== -1) {
    positions.push(i);
    i += marker.length;
  }
  for (let p = positions.length - 1; p >= 0; p--) {
    const rest = text.slice(positions[p] + marker.length).trim();
    const start = rest.indexOf('{');
    if (start === -1) continue;
    const end = rest.lastIndexOf('}');
    if (end <= start) continue;
    const block = rest.slice(start, end + 1);
    try {
      JSON.parse(block);
      return block;
    } catch {
      continue; // 这块不是合法 JSON,试更早的 marker
    }
  }
  return null;
}

module.exports = { extractResult, extractMilestone };
