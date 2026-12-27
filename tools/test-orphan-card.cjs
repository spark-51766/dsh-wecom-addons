'use strict';
/**
 * 离线自测：进度卡「孤儿收口」修复（2026-12-27）
 *  1) whole 正常流：台账随开卡/正文刷新写入，终态 finish 后清空，终态帧只留正文
 *  2) abandon：覆盖旧卡/刷新失败/停用时对当前卡发 finish:true，保留当前正文+说明，幂等
 *  3) plain 模式 abandon：发 finish:true 收口
 *  4) 崩溃恢复：台账里未收口的卡，重启认证后用 {headers:{req_id}} 补发 finish:true
 *  5) 过期记录（>10 分钟）：不发帧，只清理
 *  6) 恢复发送失败：照样清记录，不无限重试
 *  7) 超长分页：台账从旧页切到新页，续页终态把剩余正文收完
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-orphan-'));
process.env.DSH_HOME = tmp;
const addons = require('../addons.cjs');
const { createStreamSupervisor, recoverOrphanLiveCards, LIVE_CARDS_FILE } = addons;

let failed = 0;
const ok = (name, cond, extra) => {
  if (cond) { console.log('ok   ' + name); }
  else { failed += 1; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
};
const readLedger = () => { try { return JSON.parse(fs.readFileSync(LIVE_CARDS_FILE, 'utf8')); } catch { return { cards: {} }; } };
const frame = { headers: { req_id: 'req-1' } };
function fakeClient() {
  const calls = [];
  return {
    calls,
    async replyStream(f, id, content, finish) {
      calls.push({ reqId: f && f.headers && f.headers.req_id, id, content, finish: !!finish });
      return {};
    },
  };
}
/** 收口帧末尾会附本会话定位码，比较正文时先剥掉。 */
const stripPointer = (s) => String(s ?? '').replace(/\n\n> 引用（回复）这条消息，之后直接发消息即可继续这个会话（定位码 [\w-]+）。$/, '');

(async () => {
  // 1) whole 正常流
  {
    const c = fakeClient();
    const sup = createStreamSupervisor({ client: c, frame, chatId: 'ShiHao', generateStreamId: () => 'stream_gen_x', wholeMode: true, wholeStatus: () => '正在使用read…', sessionId: 'sid1', tickMs: 0 });
    sup.start('stream_1');
    const l0 = readLedger().cards['stream_1'];
    ok('开卡写入台账（streamId/reqId/mode）', !!l0 && l0.reqId === 'req-1' && l0.mode === 'whole' && l0.sid === 'sid1', JSON.stringify(l0));
    await sup.progress('正文第一段');
    const last = c.calls[c.calls.length - 1];
    ok('进度帧是 <think>状态</think>+正文', !!last && last.content === '<think>正在使用read…</think>\n正文第一段', last && last.content);
    ok('进度帧不带定位码', !!last && !last.content.includes('定位码'));
    ok('台账随正文刷新', readLedger().cards['stream_1'].body === '正文第一段');
    await sup.finishStream('正文第一段');
    const fin = c.calls[c.calls.length - 1];
    ok('终态 finish:true 正文+定位码（无 think 标签）', fin.finish === true && stripPointer(fin.content) === '正文第一段' && fin.content.includes('定位码 sid1') && !fin.content.includes('<think>'), fin.content);
    ok('终态后台账清空', !readLedger().cards['stream_1']);
  }

  // 2) abandon（覆盖旧卡）
  {
    const c = fakeClient();
    const supA = createStreamSupervisor({ client: c, frame, chatId: 'ShiHao', generateStreamId: () => 'g', wholeMode: true, wholeStatus: () => '正在使用bash…', sessionId: 'sidA', tickMs: 0 });
    supA.start('stream_A');
    await supA.progress('半截正文');
    await supA.abandon('新的消息开始处理，本进度卡停止刷新，见下方新卡片。');
    const last = c.calls[c.calls.length - 1];
    ok('abandon 对旧卡发 finish:true', last.id === 'stream_A' && last.finish === true);
    ok('abandon 保留当前正文+说明且不含 think 标签', last.content.includes('半截正文') && last.content.includes('新的消息开始处理') && !last.content.includes('<think>'), last.content);
    ok('abandon 后台账清空', !readLedger().cards['stream_A']);
    await supA.abandon('again');
    ok('abandon 幂等', c.calls.filter((x) => x.id === 'stream_A' && x.finish).length === 1);
    const r = await supA.progress('不应再发帧');
    ok('abandon 后不再发帧', c.calls.filter((x) => x.id === 'stream_A').length === 2 && r === undefined);
  }

  // 3) plain 模式 abandon
  {
    const c = fakeClient();
    const supP = createStreamSupervisor({ client: c, frame, chatId: 'x', generateStreamId: () => 'g', wholeMode: false, previewText: () => '▣ 工具…', tickMs: 0 });
    supP.start('stream_P');
    await supP.progress('▣ 工具…');
    await supP.abandon('已停止');
    const last = c.calls[c.calls.length - 1];
    ok('plain abandon 发 finish:true 收口', last.id === 'stream_P' && last.finish === true && last.content.includes('已停止'));
    ok('plain 台账清空', !readLedger().cards['stream_P']);
  }

  // 4) 崩溃恢复
  {
    const c4 = fakeClient();
    const supC = createStreamSupervisor({ client: c4, frame: { headers: { req_id: 'req-crash' } }, chatId: 'ShiHao', generateStreamId: () => 'g', wholeMode: true, wholeStatus: () => '正在整理结果…', sessionId: 'sidC', tickMs: 0 });
    supC.start('stream_crash');
    await supC.progress('崩溃前已写出的正文');
    supC.stop(); // 模拟进程消失：定时器停，卡片没收口，台账仍在
    ok('崩溃后台账仍有未收口卡', !!readLedger().cards['stream_crash'] && readLedger().cards['stream_crash'].body === '崩溃前已写出的正文');
    const c5 = fakeClient();
    const logs = [];
    await recoverOrphanLiveCards({ client: c5, journal: { write: (x) => logs.push(x) } });
    const rec = c5.calls.find((x) => x.id === 'stream_crash');
    ok('重启后补发 finish:true（带保存的 req_id）', !!rec && rec.finish === true && rec.reqId === 'req-crash', JSON.stringify(rec));
    ok('恢复帧=台账正文+重启说明', !!rec && rec.content.includes('崩溃前已写出的正文') && rec.content.includes('DSH 服务已重启'), rec && rec.content);
    ok('恢复后台账清空', !readLedger().cards['stream_crash']);
    ok('恢复写 journal 记录', logs.some((x) => x.event === 'wecom.live_stream.recover' && x.outcome === 'finished'));
  }

  // 5) 过期记录（>10 分钟）
  {
    fs.writeFileSync(LIVE_CARDS_FILE, JSON.stringify({ version: 1, cards: { stream_old: { streamId: 'stream_old', reqId: 'req-old', chat: 'x', sid: 's', mode: 'whole', startedAt: Date.now() - 11 * 60 * 1000, updatedAt: Date.now(), body: '旧正文' } } }));
    const c6 = fakeClient();
    await recoverOrphanLiveCards({ client: c6, journal: { write() { } } });
    ok('超过 10 分钟不再发帧', !c6.calls.some((x) => x.id === 'stream_old'));
    ok('过期记录被清理', !readLedger().cards['stream_old']);
  }

  // 6) 恢复发送失败：清台账不重试
  {
    fs.writeFileSync(LIVE_CARDS_FILE, JSON.stringify({ version: 1, cards: { stream_bad: { streamId: 'stream_bad', reqId: 'req-bad', chat: 'x', sid: 's', mode: 'whole', startedAt: Date.now() - 5000, updatedAt: Date.now(), body: '内容' } } }));
    const logs = [];
    await recoverOrphanLiveCards({ client: { async replyStream() { const e = new Error('expired'); e.errcode = 846608; throw e; } }, journal: { write: (x) => logs.push(x) } });
    ok('恢复失败也清台账（不反复重试）', !readLedger().cards['stream_bad']);
    ok('恢复失败写 warn journal', logs.some((x) => x.outcome === 'failed' && x.level === 'warn'));
  }

  // 7) 超长分页：台账随页切换，续页终态收完
  {
    const c8 = fakeClient();
    let seq = 0;
    const supL = createStreamSupervisor({ client: c8, frame, chatId: 'x', generateStreamId: () => `stream_page_${++seq}`, wholeMode: true, wholeStatus: () => '正在思考中…', sessionId: 's', tickMs: 0 });
    supL.start('stream_page_0');
    const big = '字'.repeat(8000); // 24000 字节 > 单页预算（~18900）
    await supL.progress(big);
    const fins = c8.calls.filter((x) => x.finish);
    ok('超长文本自动分页：第一页 finish:true', fins.length === 1 && fins[0].id === 'stream_page_0' && !fins[0].content.includes('<think>'));
    const ledgerNow = readLedger().cards;
    ok('台账从旧页切换到新页', !ledgerNow['stream_page_0'] && !!ledgerNow['stream_page_1'], Object.keys(ledgerNow).join(','));
    await supL.finishStream(big);
    const lastFin = c8.calls.filter((x) => x.finish).pop();
    ok('续页终态 finish:true 只留剩余正文', lastFin.id === 'stream_page_1' && lastFin.content.length > 0 && !lastFin.content.includes('<think>'));
    ok('两页终态都带定位码', /定位码 s/.test(fins[0].content) && /定位码 s/.test(lastFin.content));
    ok('两页正文拼起来=全文（剥掉定位码后，不丢不重）', stripPointer(fins[0].content) + stripPointer(lastFin.content) === big, `${fins[0].content.length}+${lastFin.content.length} vs ${big.length}`);
    ok('分页收口帧都不超过单帧上限', [fins[0].content, lastFin.content].every((x) => Buffer.byteLength(x, 'utf8') <= 19000));
    ok('全部收口后台账为空', Object.keys(readLedger().cards).length === 0, JSON.stringify(readLedger().cards));
  }

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('test crashed:', e); process.exit(2); });
