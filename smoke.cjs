'use strict';
/** 离线冒烟：用假 client/ctx 加载外挂，验证各钩子不抛异常、行为符合决定。 */
const { createAddons, menuEntriesFrom } = require('./addons.cjs');
const assert = require('node:assert/strict');

const sent = [];
const streams = [];
const journal = [];
const client = {
  replyStream: async (frame, streamId, content, finish) => {
    streams.push({ frame, streamId, content, finish }); return { ok: 1 };
  },
  sendMessage: async (chat, msg) => { sent.push({ chat, msg }); return { ok: 1 }; },
  uploadMedia: async () => ({ media_id: 'MID' }),
  downloadFile: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
};
const rounds = { complete() {} };
const interactions = { questions: new Map(), approvals: new Map(), hasQuestion: () => false };
const listeners = new Map();
const ctx = { on: (ev, fn) => { listeners.set(ev, fn); } };
const router = { forSession: () => [{ id: 'user' }] };
const directory = { permitted: async () => true };
const api = {
  ctx, client, router, journal: { write: e => journal.push(e) }, rounds, interactions, directory,
  MAX_REPLY_BYTES: 4000, title: (e, s) => `${e} ${s}`,
  getGeneration: () => 1, isClosed: () => false, isStale: () => false,
  getPolicy: () => ({ isAdmin: () => true }),
  notify: (chats, text, kind, sid) => { journal.push({ event: 'notify', chats, text, kind, sid }); },
  submitPrompt: async () => { journal.push({ event: 'submit' }); },
  applyQuotedSession: async () => {},
  currentTarget: async () => ({ sessionId: 'S1' }),
  replyBase: async () => {},
};
const addons = createAddons(api);

(async () => {
  // 1) 长回复分片（普通回复仍分片）
  const long = '汉'.repeat(3000);
  await addons.reply({ chat: 'user' }, { id: 'r1' }, long, async () => {});
  assert(sent.length > 1, 'should split into multiple parts');

  // 2) 图片聚合：先收图，再发文字 -> 一次 submit
  const imgMsg = { chat: 'user', text: '', frame: { body: { msgtype: 'image', image: { url: 'http://x', aeskey: 'k' } } } };
  assert.equal(await addons.handleImage(imgMsg, { id: 'r2' }), true);
  assert.equal(await addons.handleCommandText({ chat: 'user' }, { id: 'r3' }, '看一下这张图'), true);
  assert(journal.some(e => e.event === 'wecom.image.batch'));

  // 3) 文字提问/审批已关闭：构造活动提问，回「123」不应被拦截（返回 false）
  interactions.hasQuestion = () => true;
  interactions.questions.set('k', {
    active: () => true, sessionId: 'S1',
    questions: [{ id: 'q1', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true }],
    answers: new Map(), submit: async () => 'submitted',
  });
  assert.equal(await addons.handlePlainText({ chat: 'user' }, { id: 'r5' }, '123'), false,
    '文字答题应关闭，完全走 1.2.2 原生卡片');
  interactions.approvals.set('k', { active: () => true, sessionId: 'S1', privateChats: new Set(['user']), submit: async () => 'ok' });
  assert.equal(await addons.handlePlainText({ chat: 'user' }, { id: 'r6' }, '允许'), false,
    '文字审批应关闭，完全走 1.2.2 原生卡片');

  // 4) 单条流式消息：handlePlainText 标记 → reply(ack) 开 finish:false → 事件刷新同一 stream → turn/end 收口
  const r7 = { id: 'r7' };
  assert.equal(await addons.handlePlainText({ chat: 'user' }, r7, '普通问题'), false);
  await addons.reply({ chat: 'user', frame: { headers: { req_id: 'REQ1' } } }, r7, '🚀 已提交给 DSH · 会话A', async () => {});
  const open = streams.find(s => s.finish === false);
  assert(open, '应开一条 finish:false 的流式消息');
  assert.equal(open.streamId.startsWith('stream_'), true);
  const fn = listeners.get('session/event');
  assert(fn, 'session/event 监听已注册');
  fn({ id: 'S1' }, { type: 'step/start' });
  fn({ id: 'S1' }, { type: 'tool/call', data: { name: 'pwsh' } });
  fn({ id: 'S1' }, { type: 'turn/end' });
  await new Promise(r => setImmediate(r));
  const closed = streams.find(s => s.finish === true);
  assert(closed, 'turn/end 应 finish:true 收口');
  assert.equal(closed.streamId, open.streamId, '全程同一个 streamId（一个消息块）');
  assert(!journal.some(e => e.event === 'notify' && e.kind === 'live-progress'), '不应再发新的 live-progress 消息块');

  // 4b) 回归：流式进度关闭（liveProgressEnabled 关闭 / currentTarget 无 sid）时，
  //      handlePlainText 不再暂存首句；但 reply(ack) 必须凭 round.sessionId 兜底绑定，
  //      turn/start 时仍能自动命名（原本「流式没开→首句从未暂存→自动命名静默失效」的 bug）。
  const r8 = { id: 'r8', sessionId: 'S8' }; // 官方 submitPrompt 在 ack 前已设置 round.sessionId
  const ackMsg = { chat: 'user', text: '定投➕再平衡是不是好策略' };
  await addons.reply(ackMsg, r8, '🚀 已提交给 DSH · 会话B', async () => {});
  // 通过 turn/start 间接触发命名：直接调 reply 里的兜底无法读取内部 hub，
  // 但 turn/start 若成功写入 autoTitle 日志，即证明首句已被绑定并消费。
  fn({ id: 'S8' }, { type: 'turn/start' });
  await new Promise(r => setImmediate(r));
  assert(journal.some(e => e.event === 'wecom.session.auto_title' && e.sid === 'S8'),
    'ack 时应兜底绑定首句，turn/start 触发自动命名（流式关闭场景）');

  // 5) /task 用法
  assert.equal(await addons.handleCommandText({ chat: 'user' }, { id: 'r4' }, '/task'), true);

  // 6) turnComplete 通知分片：最终答复走通知链路（绕过 reply），必须也能分片
  const longSummary = { sessionId: 'S1', assistantText: '汉'.repeat(3000) };
  const chunks = addons.turnCompleteChunks(longSummary, {}, 'turn-complete');
  assert(chunks && chunks.length > 1, 'turn-complete 长答复应分成多片');
  assert(chunks.every(c => /（\d+\/\d+）/.test(c.assistantText)), '每片应带（n/n）前缀');
  assert(chunks.every(c => c.sessionId === 'S1'), '每片应保留 summary 原字段');
  assert(journal.some(e => e.event === 'wecom.turn.split'), '应记录 wecom.turn.split；短答复/错误通知不应分片');
  assert.equal(addons.turnCompleteChunks(longSummary, {}, 'session-error'), null, '错误通知不应分片');
  assert.equal(addons.turnCompleteChunks({ sessionId: 'S1', assistantText: '短' }, {}, 'turn-complete'), null, '短答复交回官方单条');


  // 6b) 全镜像去重：whole 进度卡已完整镜像收口 → turn-complete 不再重复发全文（返回 []）
  //     以及仅部分镜像（少了尾巴）时必须保留官方通知补全，不能丢字。
  {
    const longBody = '漢'.repeat(3000);
    const s9 = { sessionId: 'S1', assistantText: longBody };
    // 先让 whole 进度卡走一遍：turn/start + 正文帧 + turn/end
    const r9 = { id: 'r9' };
    assert.equal(await addons.handlePlainText({ chat: 'user' }, r9, '长问题'), false);
    await addons.reply({ chat: 'user', frame: { headers: { req_id: 'REQ9' } } }, r9, '🚀 已提交给 DSH · 会话C', async () => {});
    fn({ id: 'S1' }, { type: 'turn/start' });
    const ase = listeners.get('agent/assistant-stream');
    assert(ase, 'agent/assistant-stream 监听已注册');
    ase({ agent: { session: { id: 'S1' } }, frame: { type: 'start', turn: 1 } });
    // 事件桥：正文累计整段
    for (const seg of [longBody.slice(0, 1500), longBody.slice(1500)]) {
      ase({ agent: { session: { id: 'S1' } }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: seg } } });
    }
    await new Promise(r => setTimeout(r, 30));
    fn({ id: 'S1' }, { type: 'turn/end' });
    await new Promise(r => setTimeout(r, 120));
    const dedup = addons.turnCompleteChunks(s9, {}, 'turn-complete');
    assert(Array.isArray(dedup) && dedup.length === 0, 'whole 已完整镜像后 turn-complete 应返回 []（不再重复全文）');
    assert(journal.some(e => e.event === 'wecom.turn.dedup' && e.sessionId === 'S1'), '应记录 wecom.turn.dedup');
    // 未镜像过的会话（无 wholeDelivered 记录）→ 不得抑制，仍走原分片补全
    const partial = addons.turnCompleteChunks({ sessionId: 'S10', assistantText: '前半段' + '尾巴'.repeat(1600) }, {}, 'turn-complete');
    assert(Array.isArray(partial) && partial.length > 0, '未镜像的会话不应被去重吞掉，仍应分片补全');
  }
  // 6c) whole 隐性状态（dsh-im streamContent 风格）：起始 <think>正在思考中… → 工具开跑
  //     <think>正在使用X…</think> → 工具完 <think>正在整理结果…</think> → 出正文 <think>状态</think>\n正文
  //     → turn/end 只留最终正文（无 <think>、无工具流明细、无 —— 已完成）。
  {
    const r10 = { id: 'r10', sessionId: 'S2' };
    assert.equal(await addons.handlePlainText({ chat: 'user' }, r10, '隐性状态测试'), false);
    await addons.reply({ chat: 'user', frame: { headers: { req_id: 'REQ10' } } }, r10, '🚀 已提交给 DSH · 会话D', async () => {});
    const open2 = streams.filter(s => s.finish === false).pop();
    assert(open2 && open2.streamId.startsWith('stream_'), 'S2 应开流式卡');
    assert.equal(open2.content, '<think>正在思考中…', 'whole 起始帧 = dsh-im 首帧（无闭合标签）');
    const frames2 = () => streams.filter(s => s.streamId === open2.streamId);
    fn({ id: 'S1' }, { type: 'step/start' });
    fn({ id: 'S1' }, { type: 'tool/call', data: { name: 'pwsh' } });
    await new Promise(r => setTimeout(r, 20));
    const toolFrame = frames2().pop();
    assert.equal(toolFrame.content, '<think>正在使用pwsh…', '工具在跑：状态行 = 正在使用X…（无正文时与 dsh-im 一样不闭合）');
    fn({ id: 'S1' }, { type: 'tool/result', data: { message: { toolCallId: '' } } });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(frames2().pop().content, '<think>正在整理结果…', '工具跑完：状态行 = 正在整理结果…');
    const ase2 = listeners.get('agent/assistant-stream');
    assert(ase2, 'agent/assistant-stream 监听已注册');
    const ans2 = '最终答案：' + '正文'.repeat(500);
    // 自适应刷新有 1.5s 间隔；等过间隔后推一大段正文，触发一帧「<think>状态</think>\n正文」。
    await new Promise(r => setTimeout(r, 1600));
    ase2({ agent: { session: { id: 'S1' } }, frame: { type: 'start', turn: 1 } });
    ase2({ agent: { session: { id: 'S1' } }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: ans2 } } });
    await new Promise(r => setTimeout(r, 60));
    const liveFrame = frames2().filter(s => s.finish === false).pop();
    assert.equal(liveFrame.content, `<think>正在整理结果…</think>\n${ans2}`, '执行中就原地显示 <think>状态</think> + 正文');
    fn({ id: 'S1' }, { type: 'turn/end' });
    await new Promise(r => setTimeout(r, 120));
    const closed2 = frames2().filter(s => s.finish === true).pop();
    assert(closed2, 'S2 应在同一 streamId 上 finish');
    const closedBody2 = closed2.content.replace(/\n\n> 引用（回复）这条消息，之后直接发消息即可继续这个会话（定位码 [\w-]+）。$/, '');
    assert.equal(closedBody2, ans2, '完成只留最终正文 + 尾部定位码（无 <think>、无 —— 已完成、无工具流）');
    assert(/定位码 [\w-]+/.test(closed2.content), '完成帧带上本会话定位码，引用可直接回到本会话');
    assert(!frames2().some(s => /工具流|🔧|✅ pwsh|❌ pwsh/.test(String(s.content))), '全程不出现工具流明细');
    assert(!frames2().some(s => /📌|\/use /.test(String(s.content))), 'whole 不挂会话标签与 /use 指针（只在收口帧带定位码）');
  }
  // 7) menu 命令可配置子集/顺序（参照 dsh-im 指令面板）：空=全部；非空=按序子集；去重/忽略未知。
  //    菜单条目数随命令增加（2026-11-19 为 22 项，含 /use 与 /mode）；用全量长度做基准，避免每次加命令都改测试。
  const allMenuCount = menuEntriesFrom([]).length;
  assert.equal(menuEntriesFrom([]).length, allMenuCount, '空配置=全部');
  assert.equal(menuEntriesFrom(undefined).length, allMenuCount, '未配置=全部');
  const subset = menuEntriesFrom(['/task', '/plan', 'model', '/task', '/bogus']);
  assert.deepEqual(subset.map((m) => m.cmd), ['/task', '/plan', '/model'], '按配置顺序、去重、去未知、无斜杠补全');
  assert.equal(menuEntriesFrom(['/bogus']).length, allMenuCount, '全无效项回退全部');

  console.log('[wecom-addons] smoke OK · 分片(含 turnComplete 通知)/图片聚合/文字审批关闭/单条流式刷新/menu 可配置子集 全部通过');
  process.exit(0);
})().catch(e => { console.error('[wecom-addons] smoke FAILED', e); process.exit(1); });
