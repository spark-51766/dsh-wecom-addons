'use strict';
/**
 * 离线自测：引用定位兜底（2026-12-27）
 *  1) 企微去 Markdown / 换列表符 / 截断后的引用文本能规范成同一串
 *  2) 无定位码的旧答复引用，能用 assistant 原文在当天日志里找回首会话
 *  3) 带省略号的截断引用按前缀也能找回
 *  4) 无关引用 / 太短的引用不乱投（返回 undefined）
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-quote-'));
const logs = path.join(tmp, 'wecom-bot', 'logs');
fs.mkdirSync(logs, { recursive: true });

let failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { console.log('ok   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
};
const pad = (n) => String(n).padStart(2, '0');
const today = new Date();
const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;

const SID = 'session-57b8eef0-2e6d-4e27-8ea1-b9e0d4cbed1d';
const OTHER = 'session-75f1beb6-4925-4307-90e1-925ab3258a6e';
const assistant = '`M` 和 `S` 是硬件做**重量化**时用的两个参数：\n\n- **`M`**：乘法；\n- **`S`**：右移。\n\n## 为什么\n\n比例 `M / 2^S` = 0.5。\n\n' + '补充说明'.repeat(40);
// 模拟企微引用回传：去反引号/加粗/标题井号，列表符变 ·
const quoted = assistant.replace(/`/g, '').replace(/\*\*/g, '').replace(/^#+\s*/gm, '').replace(/^- /gm, '· ');
const lines = [
  { ts: '2026-12-27T13:46:42.000Z', event: 'dsh.turn.end', sessionId: SID, assistant },
  { ts: '2026-12-27T13:50:00.000Z', event: 'dsh.turn.end', sessionId: OTHER, assistant: '另一段完全不相干的回答，内容是别的主题，不该被引用命中。' },
  { ts: '2026-12-27T13:51:00.000Z', event: 'wecom.send', chatId: 'x', request: { body: { msgtype: 'markdown', markdown: { content: '通知没有 sessionId 字段，不参与匹配。' } } } },
];
fs.writeFileSync(path.join(logs, `${day}.jsonl`), lines.map((x) => JSON.stringify(x)).join('\n') + '\n');

(async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'host', 'bridge', 'quote-history.js')).href);
  const { normalizeQuoteText, findQuotedSession } = mod;

  ok('规范化：格式差异归一',
    normalizeQuoteText('`M` 和 **S**\n\n- 乘法\n## 标题\n[链接](http://x)') === normalizeQuoteText('M 和 S\n· 乘法\n标题\n链接'),
    normalizeQuoteText('`M` 和 **S**\n\n- 乘法\n## 标题\n[链接](http://x)'));

  const found = await findQuotedSession(quoted, { logDir: logs });
  ok('完整旧引用命中原会话', found === SID, String(found));

  const truncated = quoted.slice(0, 90) + '…';
  const found2 = await findQuotedSession(truncated, { logDir: logs });
  ok('截断旧引用按前缀命中原会话', found2 === SID, String(found2));

  ok('无关引用不乱投', (await findQuotedSession('完全无关的一段引用文本，日志里没有匹配', { logDir: logs })) === undefined);
  ok('太短引用不匹配', (await findQuotedSession('M 和 S', { logDir: logs })) === undefined);
  ok('空引用不匹配', (await findQuotedSession('', { logDir: logs })) === undefined);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('test crashed:', e); process.exit(2); });
