// tools/patches.cjs — 补丁清单（canonical）
//
// 唯一权威的「官方 bridge/index.js 要改哪些地方」清单。每一项是 [锚点原文, 注入文本]，
// 全部字面量精确匹配。rebase.cjs 用它把补丁重打进官方新版；反向（注入文本 → 锚点）
// 用于把已注入的 dist 还原成干净源。
//
// 标记 `/* @wecom-addons-hook */` 保留在注入文本里：它是 host/bridge/index.js 里
// 补丁块的唯一标识，也是 rebase 自检「补丁是否齐」的依据。EXPECTED_MARKERS 必须等于
// 注入文本里标记出现的总次数。

const MARKER = '/* @wecom-addons-hook */';

/** 注入文本里标记的出现次数（rebase 与状态端点都拿它做完整性校验）。
 *  14 项 PATCHES 每项的注入文本各含 1 个标记；另加一项「stop() 里调
 *  __wecomAddons.dispose()」的清理补丁（第 15 项），合计 15。host/bridge/index.js
 *  与官方已注入 dist 实测都是 15，改 PATCHES 时这个数必须同步。 */
const EXPECTED_MARKERS = 15;

/**
 * 注入清单。每一项有两种合法形态：
 *   [锚点, 注入文本]                          —— 单一写法
 *   [[锚点A, 注入A], [锚点B, 注入B], ...]      —— 多版本变体（按新→旧给出）
 * 多版本变体用于「同一处逻辑补丁在不同官方版本里源码形状不同」的情况：锚点与
 * 注入文本必须成对，因为注入文本本身也要贴合对应版本的上下文（例如 1.2.2 的
 * runCommand 调用没有 replyCards，注入文本里就不能出现它，否则运行时 ReferenceError）。
 * apply/revert 命中任一变体即算成功。新增变体时优先放在数组最前面（最新版本）。
 */
const PATCHES = [
  // 1) 顶部：createRequire 用于加载本 bundle 里的 addons.cjs
  ['import { createInteractionRegistry } from \'./interactions.js\';',
    'import { createInteractionRegistry } from \'./interactions.js\';\n' +
    MARKER + '\nimport { createRequire as __wecomAddonsCreateRequire } from \'node:module\';\n' +
    'const __wecomAddonsRequire = __wecomAddonsCreateRequire(import.meta.url);'],

  // 2) createBridge 内：构造 addons（拿到 bridge 的闭包变量）
  //    路径用 `../../addons.cjs`（相对本文件解析），包目录改名/搬迁都不会失效。
  ['    const replay = createReplayGuard();',
    '    const replay = createReplayGuard();\n' +
    MARKER + '\n' +
    '    for (const __k of Object.keys(__wecomAddonsRequire.cache)) { if (__k.includes(\'wecom-addons-plugin\') && __k.endsWith(\'addons.cjs\')) delete __wecomAddonsRequire.cache[__k]; }\n' +
    '    const __wecomAddons = __wecomAddonsRequire(\'../../addons.cjs\').createAddons({\n' +
    '        ctx, client, router, journal, rounds, interactions, directory, selection,\n' +
    '        MAX_REPLY_BYTES, title,\n' +
    '        getGeneration: () => generation, isClosed: () => closed,\n' +
    '        isStale: ticket => stale(ticket), getPolicy: () => policy,\n' +
    '        notify: (chats, text, kind, sid) => notify(chats, text, kind, sid),\n' +
    '        submitPrompt: (m, r, c) => submitPrompt(m, r, c),\n' +
    '        applyQuotedSession: (m, r) => applyQuotedSession(m, r),\n' +
    '        currentTarget: m => currentTarget(m),\n' +
    '        replyBase: (m, r, t) => __wecomAddonsReplyBase(m, r, t),\n' +
    '    });'],

  // 3) reply()：改名保留原实现作为 base，新增 wrapper 走分片
  ['    async function reply(message, round, text) {',
    MARKER + '\n    async function __wecomAddonsReplyBase(message, round, text) {'],
  ['    const commandServices = {',
    MARKER + '\n    async function reply(message, round, text) {\n' +
    '        return __wecomAddons.reply(message, round, text, (m, r, t) => __wecomAddonsReplyBase(m, r, t));\n' +
    '    }\n' +
    '    const commandServices = {'],

  // 4) submitPrompt：content 支持 image 块数组（原生只接受字符串）
  ['            content: [{ type: \'text\', text: content }],',
    '            content: Array.isArray(content) ? content : [{ type: \'text\', text: content }],' + MARKER],

  // 5) handleMessage 非文本分支：图片接管
  ['        if (message.msgtype !== \'text\') {\n            await reply(message, round, `${title(\'⚠️\', \'目前只支持文本消息\')}\\n\\n图片、语音、文件暂时无法提交给 DSH。`);',
    MARKER + '\n        if (message.msgtype !== \'text\') {\n' +
    '            if (await __wecomAddons.handleImage(message, round)) return;\n' +
    '            await reply(message, round, `${title(\'⚠️\', \'目前只支持文本消息\')}\\n\\n图片、语音、文件暂时无法提交给 DSH。`);'],

  // 6) parseCommand 之前：/task /push / 图片 caption
  ['        const command = parseCommand(content);',
    MARKER + '\n        if (await __wecomAddons.handleCommandText(message, round, content)) return;\n' +
    '        const command = parseCommand(content);'],

  // 7) submitPrompt(content) 之前：纯文字回答提问/审批
  ['        await submitPrompt(message, round, content);\n    }',
    MARKER + '\n        if (await __wecomAddons.handlePlainText(message, round, content)) return;\n' +
    '        await submitPrompt(message, round, content);\n    }'],

  // 8) recipients()：管理员只收「有绑定」的会话通知（NOTIFY_UNBOUND_SESSIONS 开关）
  ['        if (settings.adminUserIds.length && await directory.permitted(sessionId)) {\n' +
   '            for (const admin of settings.adminUserIds)\n' +
   '                chats.add(admin);\n' +
   '        }',
    '        if (settings.adminUserIds.length && await directory.permitted(sessionId)\n' +
    '                && __wecomAddons.allowAdminNotify(sessionId)) {\n' +
    '            for (const admin of settings.adminUserIds)\n' +
    '                chats.add(admin);\n' +
    '        }' + MARKER],

  // 9) authenticated：首次认证成功后给管理员推一条「服务已重启」通知
  //    标记缀在结尾（不是开头）——与已注入 dist 的既有形态一致，revert 才不会错位。
  ['        client.on(\'authenticated\', () => {\n' +
   '            displaced = false;\n' +
   '            status.set(\'online\');\n' +
   '            outbox.setOnline(true);\n' +
   '        });',
    '        client.on(\'authenticated\', () => {\n' +
    '            displaced = false;\n' +
    '            status.set(\'online\');\n' +
    '            outbox.setOnline(true);\n' +
    '            __wecomAddons.notifyBoot();\n' +
    '        });' + MARKER],

  // 10) onTurnEnd：最终答复（通知路径）分片。官方 turnCompleteNotice 把正文砍到
  //     2800 字节、outbox 再砍到 3500，且这条链路不经过 reply()，所以 reply() 的
  //     分片从未作用于模型最终答复。这里在正文尚完整时用 addons 切成多条，
  //     逐条走官方 turnCompleteNotice + notify；addons 返回 null 时保持官方单条。
  //     标记缀在开头——与已注入 dist 的既有形态一致。
  ['        notify(chats, turnCompleteNotice(safe, info), kind, session.id);',
    MARKER + '\n        const __turnChunks = __wecomAddons.turnCompleteChunks(safe, info, kind);\n' +
    '        if (__turnChunks) {\n' +
    '            for (const __chunk of __turnChunks) notify(chats, turnCompleteNotice(__chunk, info), kind, session.id);\n' +
    '        } else {\n' +
    '            notify(chats, turnCompleteNotice(safe, info), kind, session.id);\n' +
    '        }'],

  // 11) recipients()：把「订阅了这个会话」的其它对话也加入通知对象（多会话订阅）。
  //     订阅是显式逐会话选择，不受 notifyUnboundSessions 全局开关影响：
  //     只要某对话主动订阅了 sessionId，它的通知就该投过去。
  ['        const unique = [...chats];',
    '        for (const __subChat of __wecomAddons.subscriberChats(sessionId)) chats.add(__subChat);' + MARKER + '\n' +
    '        const unique = [...chats];'],

  // 12) outbox.allow：recipients() 已把订阅对话加进来，但出队闸门还会再过滤一次
  //     （非绑定、非管理员范围的对话会被丢掉）。这里为「确实订阅了该会话」的对话放行，
  //     使订阅对管理员 Workspace 范围之外的会话同样生效。审批类通知在上面已提前返回，
  //     不受影响。
  ['            return router.forSession(notice.sessionId).some(binding => binding.id === notice.chat) || scopedAdmin;',
    '            return router.forSession(notice.sessionId).some(binding => binding.id === notice.chat) || scopedAdmin' +
    ' || __wecomAddons.isSubscriberChat(notice.chat, notice.sessionId);' + MARKER],

  // 14) /new 之后自动订阅新会话：官方 case 'new' 已 selection.set（自动 use 已生效），
  //     但不会把它加进收藏夹，于是通知闸门仍视为「无绑定会话」。这里在命令跑完后，
  //     若是单纯 /new，就把 selection 里那个新会话 favoriteAdd 到本 chat，
  //     与手动 /subscribe 用同一个键（message.chat），后续通知即可正常投递。
  //     1.2.3 的 runCommand 调用是多行 + replyCards；1.2.2 是单行、无 replyCards。
  //     两套锚点与注入文本成对给出，注入结果都以标记收尾。
  [[
    '        if (command) {\n            round.command = command.name;\n' +
    '            await runCommand(commandServices, {\n' +
    '                message, round,\n' +
    '                reply: text => reply(message, round, text),\n' +
    '                replyCards: (text, cards) => replyCards(message, round, text, cards),\n' +
    '            }, command);\n' +
    '            rounds.complete(round, \'command\');\n            return;\n        }',
    '        if (command) {\n            round.command = command.name;\n' +
    '            await runCommand(commandServices, {\n' +
    '                message, round,\n' +
    '                reply: text => reply(message, round, text),\n' +
    '                replyCards: (text, cards) => replyCards(message, round, text, cards),\n' +
    '            }, command);\n' +
    '            try { if (command.name === \'new\') await __wecomAddons.autoSubscribeNewSession(message); } catch { }\n' +
    '            rounds.complete(round, \'command\');\n            return;\n        }' + MARKER,
  ], [
    '        if (command) {\n            round.command = command.name;\n' +
    '            await runCommand(commandServices, { message, round, reply: text => reply(message, round, text) }, command);\n' +
    '            rounds.complete(round, \'command\');\n            return;\n        }',
    '        if (command) {\n            round.command = command.name;\n' +
    '            await runCommand(commandServices, { message, round, reply: text => reply(message, round, text) }, command);\n' +
    '            try { if (command.name === \'new\') await __wecomAddons.autoSubscribeNewSession(message); } catch { }\n' +
    '            rounds.complete(round, \'command\');\n            return;\n        }' + MARKER,
  ]],
  // 15) bridge.stop()：停桥时调 addons.dispose()，清掉旧 hub 的 timer / supervisor / ctx 监听。
  //     2026-12-15 旧 runtime 泄漏：reconfigure 换桥后旧 hub 的 10s refreshStream 与 5s push 轮询仍在跑。
  ['            offQuestion?.();\n            offApproval?.();',
    '            offQuestion?.();\n            offApproval?.();\n' +
    '            try {\n' +
    '                __wecomAddons.dispose?.();\n' +
    '            }\n' +
    '            catch {\n' +
    '                log.warn(\'WeCom addons dispose failed\');\n' +
    '            }' + MARKER],
];

// plan 审阅卡重放：官方 onQuestion 的 plan-review 分支把计划踢回 DSH 页面，
// 只发「👀 等待审阅」文字、不推 .md 也不推审批卡。这里把它改成推计划正文 +
// 落入标准 waitQuestion + questionCard 链路。锚点在 1.2.2/1.2.3 完全一致。
const PLAN_ANCHOR =
  '        // A text reply cannot represent a plan review or content it never showed:\n' +
  '        // WeCom must not claim these, not even with a free-text answer.\n' +
  '        if (request.questions.some(q => q.intent?.kind === \'plan-review\' || Boolean(q.detail))) {\n' +
  '            journal.write({ event: \'dsh.question\', sessionId, delegated: \'review\', questions: request.questions, chats });\n' +
  '            notify(chats, reviewNotice(sessionId, info.title), \'review\', sessionId);\n' +
  '            return next();\n' +
  '        }';
const PLAN_REPLACEMENT =
  '        // A plan review can be answered on WeCom: push the full plan as a file to\n' +
  '        // every recipient chat, then fall through to the standard question-card\n' +
  '        // chain (Approve / Keep planning / free-text). Only the official text\n' +
  '        // notice remains as a fallback when the interaction transport is down.\n' +
  '        if (request.questions.some(q => q.intent?.kind === \'plan-review\' || Boolean(q.detail))) {\n' +
  '            try {\n' +
  '                journal.write({ event: \'dsh.question\', sessionId, delegated: \'review-wecom\', questions: request.questions, chats });\n' +
  '                void __wecomAddons.pushPlanDocument(chats, request.questions, info.title);\n' +
  '            } catch (error) {\n' +
  '                journal.write({ event: \'dsh.question\', sessionId, delegated: \'review\', questions: request.questions, chats, error: String(error && error.message || error) });\n' +
  '                notify(chats, reviewNotice(sessionId, info.title), \'review\', sessionId);\n' +
  '                return next();\n' +
  '            }\n' +
  '        }';

/** plan-review 是否已重放。 */
function planApplied(text) {
  return typeof text === 'string'
    && text.includes("delegated: 'review-wecom'")
    && text.includes('pushPlanDocument(chats, request.questions, info.title)');
}

/** 把一项 PATCHES 规范成 [{anchor, replacement}] 变体数组。 */
function variantsOf(entry) {
  if (!Array.isArray(entry)) return [];
  // 多版本形态：entry[0] 是数组
  if (Array.isArray(entry[0])) {
    return entry
      .filter(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string')
      .map(([anchor, replacement]) => ({ anchor, replacement }));
  }
  if (entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
    return [{ anchor: entry[0], replacement: entry[1] }];
  }
  return [];
}

/**
 * 把干净源注入成带补丁的版本。
 * @param {string} clean 官方原始 bridge/index.js
 * @returns {{ ok: boolean, text: string, applied: number[], missed: number[], planApplied: boolean }}
 */
function apply(clean) {
  let text = clean;
  const applied = [];
  const missed = [];
  PATCHES.forEach((entry, i) => {
    const variant = variantsOf(entry).find(v => text.includes(v.anchor));
    if (!variant) { missed.push(i + 1); return; }
    text = text.replace(variant.anchor, () => variant.replacement);
    applied.push(i + 1);
  });
  let plan = planApplied(text);
  if (!plan && text.includes(PLAN_ANCHOR)) {
    text = text.replace(PLAN_ANCHOR, () => PLAN_REPLACEMENT);
    plan = planApplied(text);
  }
  return { ok: missed.length === 0 && plan, text, applied, missed, planApplied: plan };
}

/**
 * 反向：把已注入的版本还原成干净源（仅在没有 pristine 副本时兜底取材）。
 * 逆序替换，避免短锚点先吃掉长注入文本里的片段；每个变体都试，命中即停。
 * 注意：该路径依赖「注入文本唯一」，官方源码若出现相同片段可能还原不精确，
 * 因此 rebase 主路径始终是「pristine 干净源 + apply」，本函数只做参考。
 * @returns {{ ok: boolean, text: string, reversed: number[], missed: number[] }}
 */
function revert(injected) {
  let text = injected;
  const reversed = [];
  const missed = [];
  for (let i = PATCHES.length - 1; i >= 0; i--) {
    const variant = variantsOf(PATCHES[i]).find(v => text.includes(v.replacement));
    if (!variant) { missed.push(i + 1); continue; }
    text = text.replace(variant.replacement, () => variant.anchor);
    reversed.push(i + 1);
  }
  if (planApplied(text)) text = text.replace(PLAN_REPLACEMENT, () => PLAN_ANCHOR);
  const clean = countMarkers(text) === 0;
  return { ok: clean && missed.length === 0, text, reversed, missed };
}

/** 统计补丁标记数量（完整性自检）。 */
function countMarkers(text) {
  return typeof text === 'string' ? text.split(MARKER).length - 1 : 0;
}

module.exports = {
  MARKER, EXPECTED_MARKERS, PATCHES, PLAN_ANCHOR, PLAN_REPLACEMENT,
  apply, revert, planApplied, countMarkers,
};
