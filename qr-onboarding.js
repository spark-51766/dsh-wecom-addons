// 扫码接入控制器（宿主侧）：维护二维码授权会话，扫码成功后把 secret 写进 DSH 凭据库、
// 把本机连接身份（botId + secretRef）落盘，然后请求重载插件重建企微连接。
// 与 HTTP 框架解耦：companion（127.0.0.1:18771）和 DSH 认证路由都调用同一个 handle()。
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const QR_ROUTE_PREFIX = '/api/wecom-addons/qr';
const MAX_KEPT_ATTEMPTS = 8;
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** 用 qrcode 包把腾讯校验地址渲染成 PNG data URL（浏览器 <img> 直接显示）。 */
export async function renderQrDataUrl(value) {
  const mod = require('qrcode');
  const QRCode = mod && typeof mod.toDataURL === 'function' ? mod : mod && mod.default;
  if (!QRCode || typeof QRCode.toDataURL !== 'function') throw new Error('qrcode 模块不可用');
  return QRCode.toDataURL(String(value), {
    type: 'image/png', errorCorrectionLevel: 'M', margin: 2, width: 320,
  });
}

/**
 * @param {object} deps
 * @param {{start:Function, poll:Function}} deps.qrAuth  WecomQrAuth 实例
 * @param {{set:Function, resolve?:Function}} deps.credentials  DSH 凭据服务
 * @param {() => string} deps.getSecretRef  当前配置的凭据引用名（默认 WECOM_BOT_SECRET）
 * @param {(info:{botId:string,secretRef:string,boundAt:string,source:string}) => any} deps.persistConnection
 * @param {() => any} deps.requestRestart  重载插件（重建连接）
 * @param {{info:Function, warn:Function}} [deps.log]
 * @param {() => number} [deps.now]
 * @param {number} [deps.restartDelayMs]  响应返回后再重载，留一点时间让前端拿到结果
 * @param {(value:string) => Promise<string>} [deps.encodeQr]
 */
export function createQrOnboarding({
  qrAuth,
  credentials,
  getSecretRef,
  persistConnection,
  requestRestart,
  log = console,
  now = () => Date.now(),
  restartDelayMs = 500,
  encodeQr = renderQrDataUrl,
} = {}) {
  if (!qrAuth || typeof qrAuth.start !== 'function' || typeof qrAuth.poll !== 'function') {
    throw new TypeError('createQrOnboarding 需要 qrAuth（start/poll）');
  }
  if (!credentials || typeof credentials.set !== 'function') {
    throw new TypeError('createQrOnboarding 需要 ctx.credentials.set()');
  }
  if (typeof persistConnection !== 'function') throw new TypeError('createQrOnboarding 需要 persistConnection()');

  const attempts = new Map();
  let restartTimer = null;
  let disposed = false;

  function view(a) {
    return {
      ok: true,
      attemptId: a.id,
      status: a.status,
      qrDataUrl: a.qrDataUrl,
      verificationUrl: a.verificationUrl,
      expiresAt: a.expiresAt,
      pollIntervalMs: a.pollIntervalMs,
      ...(a.botId ? { botId: a.botId } : {}),
      ...(a.secretRef ? { secretRef: a.secretRef } : {}),
      ...(a.error ? { error: a.error } : {}),
    };
  }

  function prune() {
    if (attempts.size <= MAX_KEPT_ATTEMPTS) return;
    for (const [id, a] of attempts) {
      if (attempts.size <= MAX_KEPT_ATTEMPTS) break;
      if (a.status !== 'waiting' && a.status !== 'binding' && !a.inflight) attempts.delete(id);
    }
  }

  function scheduleRestart() {
    if (disposed || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      Promise.resolve()
        .then(() => requestRestart())
        .catch((e) => log.warn?.('[wecom-addons] 扫码绑定后重载插件失败（请手动重启 DSH 使新连接生效）：' + (e && e.message || e)));
    }, restartDelayMs);
  }

  async function bind(a, result) {
    a.status = 'binding';
    const botId = result.remoteBotId;
    const secret = result.secret;
    let secretRef = 'WECOM_BOT_SECRET';
    try {
      const configured = String((typeof getSecretRef === 'function' ? getSecretRef() : '') || '').trim();
      if (configured) secretRef = configured;
    } catch { /* 用默认引用名 */ }
    try {
      await credentials.set(secretRef, secret);
    } catch (e) {
      a.status = 'failed';
      a.qrDataUrl = '';
      a.error = '写入 DSH 凭据库失败：' + (e && e.message || e);
      return;
    }
    try {
      await persistConnection({ botId, secretRef, boundAt: new Date(now()).toISOString(), source: 'wecom-qr' });
    } catch (e) {
      a.status = 'failed';
      a.qrDataUrl = '';
      a.error = '保存本机连接信息失败：' + (e && e.message || e);
      return;
    }
    a.botId = botId;
    a.secretRef = secretRef;
    a.error = '';
    a.qrDataUrl = '';
    a.status = 'connected';
    log.info?.('[wecom-addons] 扫码绑定成功：' + botId + '（凭据引用 ' + secretRef + '），即将重载插件并连接企微…');
    scheduleRestart();
  }

  async function doPoll(a) {
    let result;
    try {
      result = await qrAuth.poll({ scode: a.scode });
    } catch (e) {
      a.error = '轮询企业微信授权状态失败：' + (e && e.message || e);
      return;
    }
    if (!result || result.status === 'waiting') {
      a.error = '';
      return;
    }
    if (result.status === 'expired') {
      a.status = 'expired';
      a.qrDataUrl = '';
      a.error = '';
      return;
    }
    if (result.status === 'failed') {
      a.status = 'failed';
      a.qrDataUrl = '';
      a.error = '企业微信授权未通过，请重新扫码';
      return;
    }
    if (result.status === 'success') {
      a.error = '';
      await bind(a, result);
    }
  }

  async function start() {
    if (disposed) throw new Error('插件正在重载，请稍后重试');
    // 同一时间只保留一个待扫的码：旧的未扫会话直接置为 cancelled。
    for (const a of attempts.values()) {
      if (a.status === 'waiting') { a.status = 'cancelled'; a.qrDataUrl = ''; }
    }
    const started = await qrAuth.start();
    const attempt = {
      id: randomUUID(),
      scode: started.scode,
      verificationUrl: started.verificationUrl,
      expiresAt: started.expiresAt || (now() + 5 * 60_000),
      pollIntervalMs: started.pollIntervalMs || 3000,
      qrDataUrl: await encodeQr(started.verificationUrl),
      status: 'waiting',
      createdAt: now(),
      inflight: null,
      error: '',
    };
    attempts.set(attempt.id, attempt);
    prune();
    return view(attempt);
  }

  async function poll(attemptId) {
    const a = attempts.get(String(attemptId || ''));
    if (!a) return { ok: false, status: 'missing', error: '二维码会话已失效，请重新获取' };
    // 绑定进行中（binding）：等一下这次绑定收尾再返回终态，别让并发的轮询拿到中间状态。
    if (a.status === 'binding' || (a.status === 'waiting' && a.inflight)) {
      if (a.inflight) await a.inflight;
      return view(a);
    }
    if (a.status !== 'waiting') return view(a);
    if (now() >= a.expiresAt) {
      a.status = 'expired';
      a.qrDataUrl = '';
      return view(a);
    }
    if (!a.inflight) {
      a.inflight = doPoll(a).finally(() => { a.inflight = null; });
    }
    await a.inflight;
    return view(a);
  }

  async function cancel(attemptId) {
    const a = attempts.get(String(attemptId || ''));
    if (a && a.status === 'waiting') {
      a.status = 'cancelled';
      a.qrDataUrl = '';
    }
    return { ok: true, status: 'cancelled' };
  }

  async function handle(action, body = {}) {
    const input = body && typeof body === 'object' ? body : {};
    switch (action) {
      case 'start': return start();
      case 'poll': return poll(input.attemptId);
      case 'cancel': return cancel(input.attemptId);
      default: return { ok: false, error: 'unknown action' };
    }
  }

  function dispose() {
    disposed = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    for (const a of attempts.values()) { a.status = 'cancelled'; a.qrDataUrl = ''; }
    attempts.clear();
  }

  return { start, poll, cancel, handle, dispose };
}

/** DSH Connection Fetch 路由（同源、认证）；返回 [start, poll, cancel] 三条 POST 路由。 */
export function qrFetchRoutes(controller) {
  const makeRoute = (action) => ({
    path: `${QR_ROUTE_PREFIX}/${action}`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      let body = {};
      try {
        body = await request.json();
      } catch { /* 空体按 {} 处理 */ }
      try {
        const result = await controller.handle(action, body);
        return jsonResponse(result, 200);
      } catch (e) {
        return jsonResponse({ ok: false, error: String(e && e.message || e) }, 502);
      }
    },
  });
  return ['start', 'poll', 'cancel'].map(makeRoute);
}
