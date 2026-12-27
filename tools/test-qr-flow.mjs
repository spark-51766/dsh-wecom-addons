// 扫码接入链路单测（离线、mock，不触网、不碰真实凭据）：
//   node tools/test-qr-flow.mjs
import assert from 'node:assert/strict';
import { WecomQrAuth } from '../qr-auth.js';
import { createQrOnboarding, qrFetchRoutes, renderQrDataUrl } from '../qr-onboarding.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1) WecomQrAuth：协议 + 地址校验 ----------
{
  const calls = [];
  const auth = new WecomQrAuth({
    platform: 2,
    clock: () => 1000,
    fetch: async (url) => {
      calls.push(String(url));
      const u = new URL(String(url));
      if (u.pathname.endsWith('/generate')) {
        return new Response(JSON.stringify({ data: { scode: 'sc-1', auth_url: 'https://work.weixin.qq.com/ai/qc/scan?code=1' } }), { status: 200 });
      }
      const scode = u.searchParams.get('scode');
      if (scode === 'ok') {
        return new Response(JSON.stringify({ data: { status: 'success', bot_info: { botid: 'bot-abc', secret: 'sec-xyz' } } }), { status: 200 });
      }
      if (scode === 'exp') return new Response(JSON.stringify({ data: { status: 'expired' } }), { status: 200 });
      if (scode === 'fail') return new Response(JSON.stringify({ data: { status: 'failed' } }), { status: 200 });
      return new Response(JSON.stringify({ data: { status: 'wait' } }), { status: 200 });
    },
  });
  const started = await auth.start();
  assert.equal(started.scode, 'sc-1');
  assert.equal(started.verificationUrl, 'https://work.weixin.qq.com/ai/qc/scan?code=1');
  assert.equal(started.expiresAt, 1000 + 5 * 60_000, 'TTL 5 分钟');
  assert.equal(started.pollIntervalMs, 3000);
  assert.ok(calls[0].includes('source=deepseek-harness') && calls[0].includes('plat=2'));

  assert.deepEqual(await auth.poll({ scode: 'wait' }), { status: 'waiting' });
  assert.deepEqual(await auth.poll({ scode: 'exp' }), { status: 'expired' });
  assert.deepEqual(await auth.poll({ scode: 'fail' }), { status: 'failed' });
  assert.deepEqual(await auth.poll({ scode: 'ok' }), { status: 'success', remoteBotId: 'bot-abc', secret: 'sec-xyz' });
  await assert.rejects(() => auth.poll({ scode: '' }), /poll code is required/);

  const bad = new WecomQrAuth({ fetch: async () => new Response(JSON.stringify({ data: { scode: 's', auth_url: 'https://evil.example.com/qr' } }), { status: 200 }) });
  await assert.rejects(() => bad.start(), /invalid data/);
}

// ---------- 2) renderQrDataUrl：真实 qrcode 包渲染 ----------
{
  const url = await renderQrDataUrl('https://work.weixin.qq.com/ai/qc/scan?code=test');
  assert.ok(url.startsWith('data:image/png;base64,'), '应返回 PNG data URL');
  assert.ok(url.length > 500, '二维码图片不应为空');
}

// ---------- 3) createQrOnboarding：绑定一次 / 重载一次 / 不泄露 secret ----------
{
  const clock = { t: 1_000_000 };
  const pollSeq = [
    { status: 'waiting' },
    { status: 'success', remoteBotId: 'bot-123', secret: 'super-secret-value' },
  ];
  const qrAuth = {
    start: async () => ({ scode: 'sc-1', verificationUrl: 'https://work.weixin.qq.com/qr', expiresAt: clock.t + 300_000, pollIntervalMs: 3000 }),
    poll: async () => pollSeq.shift() || { status: 'waiting' },
  };
  const credSets = [];
  const persisted = [];
  const savedSecrets = [];
  let restarts = 0;
  const controller = createQrOnboarding({
    qrAuth,
    credentials: { set: async (ref, value) => { credSets.push([ref, value]); savedSecrets.push(value); } },
    getSecretRef: () => 'WECOM_BOT_SECRET',
    persistConnection: (info) => { persisted.push(info); },
    requestRestart: async () => { restarts += 1; },
    log: { info() { }, warn() { } },
    now: () => clock.t,
    restartDelayMs: 25,
    encodeQr: async () => 'data:image/png;base64,AAAA',
  });

  const started = await controller.start();
  assert.equal(started.ok, true);
  assert.equal(started.status, 'waiting');
  assert.equal(started.qrDataUrl, 'data:image/png;base64,AAAA');
  assert.ok(!JSON.stringify(started).includes('super-secret-value'), 'start 结果不含 secret');

  const p1 = await controller.poll(started.attemptId);
  assert.equal(p1.status, 'waiting');
  assert.equal(credSets.length, 0);

  const p2 = await controller.poll(started.attemptId);
  assert.equal(p2.status, 'connected');
  assert.equal(p2.botId, 'bot-123');
  assert.equal(p2.secretRef, 'WECOM_BOT_SECRET');
  assert.equal(p2.qrDataUrl, '');
  assert.ok(!JSON.stringify(p2).includes('super-secret-value'), 'poll 结果不含 secret');
  assert.deepEqual(credSets, [['WECOM_BOT_SECRET', 'super-secret-value']]);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].botId, 'bot-123');
  assert.equal(persisted[0].secretRef, 'WECOM_BOT_SECRET');
  assert.equal(persisted[0].source, 'wecom-qr');
  assert.ok(!JSON.stringify(persisted).includes('super-secret-value'), 'connection.json 不应含 secret');

  await tick(60);
  assert.equal(restarts, 1, '重载应被调度恰好一次');

  const p3 = await controller.poll(started.attemptId);
  assert.equal(p3.status, 'connected');
  await tick(40);
  assert.equal(credSets.length, 1, '已连接后重复 poll 不应重复写凭据/重载');
  assert.equal(restarts, 1);

  // 过期：新会话不轮询，客户端时间超过 expiresAt
  qrAuth.start = async () => ({ scode: 'sc-2', verificationUrl: 'https://work.weixin.qq.com/qr2', expiresAt: clock.t + 10, pollIntervalMs: 3000 });
  const s2 = await controller.start();
  clock.t += 100;
  const p4 = await controller.poll(s2.attemptId);
  assert.equal(p4.status, 'expired');
  assert.equal(p4.qrDataUrl, '');

  // 取消
  clock.t -= 50;
  const s3 = await controller.start();
  const c3 = await controller.cancel(s3.attemptId);
  assert.equal(c3.status, 'cancelled');
  assert.equal((await controller.poll(s3.attemptId)).status, 'cancelled');

  // 未知会话
  const missing = await controller.poll('nope');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'missing');

  controller.dispose();
}

// ---------- 4) qrFetchRoutes：POST 路由形态 ----------
{
  const qrAuth = {
    start: async () => ({ scode: 's', verificationUrl: 'https://work.weixin.qq.com/q', expiresAt: Date.now() + 60_000, pollIntervalMs: 3000 }),
    poll: async () => ({ status: 'waiting' }),
  };
  const controller = createQrOnboarding({
    qrAuth,
    credentials: { set: async () => { } },
    getSecretRef: () => 'WECOM_BOT_SECRET',
    persistConnection: () => { },
    requestRestart: async () => { },
    log: { info() { }, warn() { } },
    encodeQr: async () => 'data:image/png;base64,BBBB',
  });
  const routes = qrFetchRoutes(controller);
  assert.deepEqual(routes.map((r) => r.path), ['/api/wecom-addons/qr/start', '/api/wecom-addons/qr/poll', '/api/wecom-addons/qr/cancel']);
  for (const r of routes) {
    assert.deepEqual(r.methods, ['POST']);
    assert.equal(r.requestBody, 'buffered');
  }
  const startRes = await routes[0].fetch(new Request('http://127.0.0.1/api/wecom-addons/qr/start', { method: 'POST', body: '{}' }));
  assert.equal(startRes.status, 200);
  const data = await startRes.json();
  assert.equal(data.status, 'waiting');
  assert.equal(data.qrDataUrl, 'data:image/png;base64,BBBB');
  const pollRes = await routes[1].fetch(new Request('http://127.0.0.1/api/wecom-addons/qr/poll', { method: 'POST', body: JSON.stringify({ attemptId: data.attemptId }) }));
  assert.equal(pollRes.status, 200);
  assert.equal((await pollRes.json()).status, 'waiting');
  // 非法 JSON 按空体处理（start 仍可跑）；未知 action 返回 ok:false；内部异常返回 502。
  const notJson = await routes[0].fetch(new Request('http://127.0.0.1/x', { method: 'POST', body: 'not json' }));
  assert.equal(notJson.status, 200);
  assert.equal((await notJson.json()).status, 'waiting');
  const unknown = await controller.handle('bogus', {});
  assert.equal(unknown.ok, false);
  const failing = createQrOnboarding({
    qrAuth,
    credentials: { set: async () => { } },
    getSecretRef: () => 'WECOM_BOT_SECRET',
    persistConnection: () => { },
    requestRestart: async () => { },
    log: { info() { }, warn() { } },
    encodeQr: async () => { throw new Error('qr render boom'); },
  });
  const failRoute = qrFetchRoutes(failing)[0];
  const failRes = await failRoute.fetch(new Request('http://127.0.0.1/x', { method: 'POST', body: '{}' }));
  assert.equal(failRes.status, 502);
  assert.equal((await failRes.json()).ok, false);
  failing.dispose();
  controller.dispose();
}

console.log('test-qr-flow: ALL PASS');
