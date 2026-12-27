// dsh-wecom-addons — 设置页的浏览器半边（client half）
//
// 根因：插件要出现在「设置页 → 左侧分段导航」（常规/模型/智能体那一列），必须注册
// settings.section 槽（带 id/order/label，组件直接渲染配置表单）。此外为兼容
// 「侧边栏 → 插件」面板，再注册 plugins.item（带标题的卡片）；要能编辑 bundle 配置，
// 还要注册 plugins.bundle.config 槽（key = 包名）。几个 key 用途不同，不能混用：
//   - configForms.get(entryId)      → "wecom-addons"（cordis.patch.yml 的 insert.id）
//   - plugins.bundle.config.key     → "dsh-wecom-addons"（npm 包名，插件管理器按名字索引）
// wecom-addons 之前只有 host half（index.js 的 Config schema），缺浏览器半边，
// 所以插件页里既没有卡片也没有开关。本文件补齐它。
//
// 写法与官方 dsh-client-ui-settings-* companion 对齐：通过 window.__ModuleLoader__.load
// 注册；settings.section 必须「无条件」注册（官方 general/models/plugins 全部如此），
// 只有 plugins.item 卡片才用 configForms.whileServed 门控——若把 section 也门控，
// host 命名空间晚到时导航项就永远不出现；require react/jsx-runtime 等原语包。
//
// 表单实现采用官方「DeveloperToolsPreference」已被验证的模式：直接订阅 configForms 的
// scope 快照，开关用 <Switch>，改动直接 scope.set（与官方 volatile 即时生效一致）。
// 这里用编译后的 jsx() 调用（不是 JSX 源码），因为本地 bundle 由 DSH 以模块方式加载。

window.__ModuleLoader__.load({
	id: "dsh-wecom-addons",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const { jsx, jsxs } = require("react/jsx-runtime");
		const React = require("react");
		const P = require("@deepseek-ai/dsh-client-ui-primitives");
		const { Switch } = P;

		// 字典命名空间（仅供表单框架文案 i18n）。
		const NS = "wecom-addons";
		// configForms 的 scope 按条目 id 取：cordis.patch.yml 的 insert.id 是
		// `wecom-addons`（plugin-manager 里显示为 `include:wecom-addons`）。包名
		// `dsh-wecom-addons` 只是 npm 安装名，没有同名配置条目，按它读会拿到空配置。
		const ENTRY_ID = "wecom-addons";
		// 插件管理器按 npm 包名索引 bundle 配置槽（见 ui-plugin-manager 的
		// `plugins.bundle.config` 文档：`entryKey: pkg.name`）。
		const PACKAGE_NAME = "dsh-wecom-addons";

		const en = {
			nav: "WeCom bot",
			title: "WeCom bot addons",
			description: "WeCom bot for DSH: QR onboarding, implicit status streaming card, long-reply splitting, /push queue, image batching, /task.",
			overridden: "Overridden",
			reset: "Reset",
			readOnly: "This deployment stores settings read-only.",
			unavailable: "This plugin is not loaded, so it cannot be configured right now.",
			save: "Save",
			saving: "Saving…",
			saveFailed: "The deployment did not accept these values; they were left for you to correct.",
			invalidNumber: "Enter a number, or leave blank to use the default.",
			gMenu: "Command menu", gReply: "Messages & replies", gProgress: "Progress & notifications",
			gImage: "Images", gPush: "Push & tasks", gAdvanced: "Advanced & diagnostics",
			gRobust: "Robustness",
		};
		const zh = {
			nav: "企微 bot",
			title: "企业微信 bot 增强",
			description: "企业微信 bot 接入 DSH：扫码绑定/换机、隐式状态单卡流式正文、长回复分片、/push 队列、图片聚合、/task 任务。",
			overridden: "已覆盖",
			reset: "恢复默认",
			readOnly: "本部署的设置为只读。",
			unavailable: "该插件当前未加载，暂时无法配置。",
			save: "保存",
			saving: "保存中…",
			saveFailed: "本部署没有接受这些值，已保留供你修改。",
			invalidNumber: "请填数字；留空表示使用默认值。",
			gMenu: "命令菜单", gReply: "消息与回复", gProgress: "进度与通知",
			gImage: "图片", gPush: "推送与任务", gAdvanced: "高级与诊断",
			gRobust: "健壮性增强",
		};

		// 全量菜单命令目录（与 addons.cjs 的 MENU_COMMANDS 对应，顺序即默认展示顺序）。
		// 浏览器半边只用它渲染勾选项；真正执行仍以服务半边的目录为准（未知 cmd 会被忽略）。
		const MENU_CATALOG = [
			{ cmd: "/help", label: "帮助" },
			{ cmd: "/model", label: "模型" },
			{ cmd: "/variant", label: "强度" },
			{ cmd: "/permission", label: "权限" },
			{ cmd: "/plan", label: "方案" },
			{ cmd: "/usage", label: "用量" },
			{ cmd: "/history", label: "历史" },
			{ cmd: "/overview", label: "概览" },
			{ cmd: "/cleanup", label: "清理" },
			{ cmd: "/title", label: "改名" },
			{ cmd: "/subscribe", label: "订阅" },
			{ cmd: "/say", label: "发消息" },
			{ cmd: "/steer", label: "插话" },
			{ cmd: "/batch", label: "批量" },
			{ cmd: "/send", label: "提交" },
			{ cmd: "/abort", label: "放弃" },
			{ cmd: "/interrupt", label: "中断" },
			{ cmd: "/push", label: "推送" },
			{ cmd: "/queue", label: "排队" },
			{ cmd: "/task", label: "任务" },
			{ cmd: "/mode", label: "忙时模式" },
			{ cmd: "/use", label: "切换会话" },
		];
		const LABEL_OF = Object.fromEntries(MENU_CATALOG.map((m) => [m.cmd, m.label]));

		// 每个开关的展示文案与类型；按分组渲染，顺序即设置页展示顺序。
		// type:"bool" → Switch；type:"number" → 数字输入框；type:"commands" → 命令勾选/排序。
		// group 只是视觉分类，不参与任何读写逻辑。
		const GROUPS = [
			{ key: "gMenu", fields: [
				{ key: "menuEnabled", label: "命令菜单", hint: "发送 /menu 弹出可点击的命令面板。", type: "bool" },
				{ key: "menuCommands", label: "菜单显示哪些命令", hint: "留空=全部；可勾选子集并调整顺序。只影响菜单，命令本身随时可手打。", type: "commands" },
				{ key: "addonCommandsEnabled", label: "自有命令", hint: "18 个自有命令与合并版 /help（含 /model、/plan 等）。", type: "bool" },
			] },
			{ key: "gReply", fields: [
				{ key: "splitReplyEnabled", label: "长回复分片", hint: "超长回复自动拆成多条发送。", type: "bool" },
				{ key: "quoteContextEnabled", label: "引用即上下文", hint: "引用一条消息后，把被引用原文拼进提交内容（默认关，需主动开启）。", type: "bool" },
				{ key: "textAnswerEnabled", label: "文字答题", hint: "直接回文字即喂回模型（已交回原生卡片，默认关）。", type: "bool" },
				{ key: "textApprovalEnabled", label: "文字审批", hint: "允许/拒绝用文字（已交回原生卡片，默认关）。", type: "bool" },
			] },
			{ key: "gProgress", fields: [
				{ key: "liveProgressEnabled", label: "流式进度", hint: "单条消息原地刷新「进行中」进度，不刷屏。", type: "bool" },
				{ key: "queueHintEnabled", label: "已排队提示", hint: "提交时若该会话正在跑，明确回「已排队」。", type: "bool" },
				{ key: "queueChoiceEnabled", label: "排队 / 插队卡片", hint: "提交到正在跑的会话时，推卡片让你选「排队」还是「插队」。", type: "bool" },
				{ key: "queueBoardEnabled", label: "排队队列卡片", hint: "发 /queue 列出当前会话排队消息，可删除 / 改内容 / 转即时引导（默认开）。", type: "bool" },
				{ key: "bootNotifyEnabled", label: "重启通知", hint: "DSH 重启完成后给管理员推一条「服务已重启」。", type: "bool" },
				{ key: "notifyUnboundSessions", label: "管理员通知范围", hint: "开=恢复官方行为（管理员收所有会话通知）；关=只收有绑定的会话（推荐）。", type: "bool" },
				{ key: "mirrorMode", label: "进度卡镜像模式", hint: "进度卡镜像哪些正文内容；可与任务清单叠加；改动即时生效。", type: "select", fallback: "compact", options: [
					{ value: "off", label: "关闭镜像（只显示进行中）" },
					{ value: "task", label: "只镜像执行步骤 / 工具" },
					{ value: "compact", label: "精简正文（末尾一段）（默认）" },
					{ value: "full", label: "全部正文（滚动，只显示最新一块）" },
					{ value: "whole", label: "隐式状态 + 正文（dsh-im 风格：单卡流式，<think> 只显示一句状态，完成只留正文，超长自动分卡）" },
					{ value: "thinking", label: "正文 + 思考" },
					{ value: "all", label: "全部：任务 + 正文 + 思考" },
				] },
				{ key: "progressCompactChars", label: "精简正文窗口字数", hint: "compact 模式显示正文末尾多少字（100–4000，默认 600）。", type: "number", min: 100, max: 4000, step: 1, fallback: 600 },
				{ key: "todoMirrorEnabled", label: "任务清单镜像", hint: "开=进度卡叠加显示会话自己维护的任务及状态刷新（默认开，可与任意正文模式叠加）；关=不显示。", type: "bool" },
				{ key: "autoTitleEnabled", label: "会话自动命名", hint: "开=新会话首句后自动改成「工作/杂项_日期_序号」并 pin 住（默认）；关=不再自动改名。", type: "bool" },
				{ key: "autoSubscribeOnSelect", label: "选中会话即订阅", hint: "开=用 /session（或 /use、引用跳转）选中会话时自动加入本对话订阅（默认）；关=不再自动订阅。", type: "bool" },
			] },
			{ key: "gImage", fields: [
				{ key: "imagesEnabled", label: "图片入站", hint: "接收企微发来的图片并转发给 DSH。", type: "bool" },
				{ key: "imageBatchEnabled", label: "图片连发聚合", hint: "把一定窗口内连发的多张图片合并为一次提交。", type: "bool" },
				{ key: "imageBatchWindowMinutes", label: "图片聚合窗口（分钟）", hint: "连发图片后等待文字说明的时长；可调 1–120 分钟。", type: "number" },
			] },
			{ key: "gPush", fields: [
				{ key: "pushEnabled", label: "文件推送", hint: "/push 把工作区文件推到聊天。", type: "bool" },
				{ key: "taskEnabled", label: "Obsidian 任务", hint: "/task 写/查 Obsidian TaskNotes 任务。", type: "bool" },
			] },
			{ key: "gAdvanced", fields: [
				{ key: "hookLayerEnabled", label: "Hook 层（自管宿主，改动需重载）", hint: "关掉后不加载内置 host/ 副本，企微 bot 不再启动。", type: "bool" },
				{ key: "companionEnabled", label: "状态端点（改动需重载）", hint: "127.0.0.1:18771 的 /api/wecom-addons/status 自检端点。", type: "bool" },
			] },
			{ key: "gRobust", fields: [
				{ key: "structuredChunkEnabled", label: "结构化分片", hint: "长回复按代码块/表格边界切分，避免 markdown 渲染破碎。", type: "bool" },
				{ key: "sendLimitPerMinute", label: "发送限流（条/分）", hint: "每会话每分钟最多发多少条（1–30，默认 15），超限自动等待，防企微 45009 限流。", type: "number", min: 1, max: 30, step: 1, fallback: 15 },
				{ key: "progressThrottleSeconds", label: "进度帧节流（秒）", hint: "流式进度至少间隔多少秒刷一帧（0=不节流保持现状，1–60）。", type: "number", min: 0, max: 60, step: 1, fallback: 0 },
				{ key: "progressFrameNumbering", label: "进度帧编号", hint: "在进度文本前加「[帧n]」序号，方便观察刷新节奏。", type: "bool" },
			] },
		];
		// 扁平列表仍保留，供任何按 key 遍历的地方使用。
		const FIELDS = GROUPS.reduce((acc, g) => acc.concat(g.fields), []);

		// 布局样式：分组卡片 + 官方同款 CSS 变量（自动适配深/浅色主题）。
		const cardStyle = {
			border: ".5px solid var(--dsw-alias-border-l2)",
			borderRadius: "12px",
			background: "var(--dsw-alias-bg-layer-1)",
			padding: "4px 20px",
			marginBottom: "18px",
		};
		const groupTitleStyle = {
			fontSize: "13px", fontWeight: 600, lineHeight: "20px",
			color: "var(--dsw-alias-label-secondary)",
			padding: "18px 0 6px",
			letterSpacing: ".02em",
		};
		const rowStyle = {
			display: "flex", justifyContent: "space-between", alignItems: "center",
			gap: "24px", padding: "14px 0",
			borderBottom: ".5px solid var(--dsw-alias-border-l2)",
		};
		const titleStyle = { fontSize: "14px", lineHeight: "20px", color: "var(--dsw-alias-label-primary)" };
		const hintStyle = { color: "var(--dsw-alias-label-secondary)", marginTop: "4px", fontSize: "12px", lineHeight: "18px" };

		// 命令勾选/排序控件：折叠下拉，默认只占一行；展开后是可滚动的紧凑勾选列表。
		// 空数组=全部；勾选生成有序子集；上移/下移调整顺序。仅影响 /menu 面板展示。
		function MenuCommandsControl(props) {
			const { value, disabled, onChange } = props;
			const configured = Array.isArray(value) ? value.filter((c) => typeof c === "string") : [];
			// 空配置 = 全选；否则按配置顺序（去重、忽略未知项）。
			const effective = configured.length
				? configured.filter((c, i) => LABEL_OF[c] && configured.indexOf(c) === i)
				: MENU_CATALOG.map((m) => m.cmd);
			const isChecked = (cmd) => effective.indexOf(cmd) >= 0;
			const toggle = (cmd) => {
				const next = isChecked(cmd) ? effective.filter((c) => c !== cmd) : effective.concat([cmd]);
				onChange(next);
			};
			const move = (cmd, delta, ev) => {
				if (ev) { if (ev.preventDefault) ev.preventDefault(); if (ev.stopPropagation) ev.stopPropagation(); }
				const i = effective.indexOf(cmd);
				const j = i + delta;
				if (i < 0 || j < 0 || j >= effective.length) return;
				const next = effective.slice();
				next[i] = next[j]; next[j] = cmd;
				onChange(next);
			};
			const [open, setOpen] = React.useState(false);
			// 显示顺序：已选（按 effective 序）在前，未选追加在后。
			const ordered = effective.map((c) => MENU_CATALOG.find((m) => m.cmd === c)).filter(Boolean)
				.concat(MENU_CATALOG.filter((m) => !isChecked(m.cmd)));
			const allSelected = effective.length === MENU_CATALOG.length;

			const trigger = {
				display: "flex", alignItems: "center", justifyContent: "space-between",
				width: "100%", padding: "7px 10px", fontSize: "13px", lineHeight: "20px",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
				background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)",
				cursor: disabled ? "default" : "pointer", textAlign: "left",
			};
			const caret = { color: "var(--dsw-alias-label-secondary)", fontSize: "10px", marginLeft: "8px" };
			const panel = {
				position: "absolute", zIndex: 20, top: "calc(100% + 4px)", left: 0, right: 0,
				maxHeight: "300px", overflowY: "auto",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px",
				background: "var(--dsw-alias-bg-layer-1)",
				boxShadow: "0 6px 20px rgba(0,0,0,.18)", padding: "6px",
			};
			const row = { display: "flex", alignItems: "center", gap: "8px", padding: "4px 6px", borderRadius: "5px", fontSize: "13px", lineHeight: "20px" };
			const rowLabel = { display: "flex", alignItems: "center", gap: "8px", flex: 1, cursor: disabled ? "default" : "pointer" };
			const num = {
				display: "inline-flex", alignItems: "center", justifyContent: "center",
				minWidth: "18px", height: "18px", padding: "0 4px", borderRadius: "9px",
				background: "var(--dsw-alias-bg-layer-3)", color: "var(--dsw-alias-label-primary)",
				fontSize: "11px", fontWeight: 600,
			};
			const arrowBtn = {
				border: "none", background: "transparent", color: "var(--dsw-alias-label-secondary)",
				cursor: "pointer", padding: "0 3px", fontSize: "13px", lineHeight: "1",
			};
			const toolRow = {
				display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px",
				padding: "2px 6px 8px", borderBottom: ".5px solid var(--dsw-alias-border-l2)", marginBottom: "4px",
			};
			const toolBtn = {
				fontSize: "12px", padding: "3px 8px", cursor: "pointer", flexShrink: 0,
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "5px",
				background: "transparent", color: "var(--dsw-alias-label-secondary)",
			};
			const tip = { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" };

			return jsxs("div", { style: { position: "relative", width: "340px", maxWidth: "100%" }, children: [
				jsxs("button", { type: "button", disabled: disabled, style: trigger,
					onClick: () => setOpen(!open), children: [
						jsx("span", { children: configured.length
							? `已显示 ${effective.length} / ${MENU_CATALOG.length} 项`
							: `默认全部（${MENU_CATALOG.length} 项）` }),
						jsx("span", { style: caret, children: open ? "▲" : "▼" }),
					] }),
				open ? jsxs("div", { style: panel, children: [
					jsxs("div", { style: toolRow, children: [
						jsx("span", { style: tip, children: "勾选要显示的命令，↑↓ 调整顺序" }),
						configured.length
							? jsx("button", { type: "button", disabled: disabled, style: toolBtn,
								onClick: () => onChange([]), children: "恢复默认" })
							: null,
					] }),
					...ordered.map((m) => {
						const checked = isChecked(m.cmd);
						const idx = effective.indexOf(m.cmd);
						return jsxs("div", { key: m.cmd, style: row, children: [
							jsx("label", { style: rowLabel, children: [
								jsx("input", { type: "checkbox", checked: checked, disabled: disabled,
									onChange: () => toggle(m.cmd) }),
								checked ? jsx("span", { style: num, children: String(idx + 1) }) : null,
								jsx("span", { children: `${m.cmd} · ${m.label}` }),
							] }),
							checked ? jsxs("span", { style: { display: "inline-flex", gap: "2px" }, children: [
								jsx("button", { type: "button", disabled: disabled || idx === 0,
									title: "上移", style: arrowBtn, onClick: (e) => move(m.cmd, -1, e), children: "↑" }),
								jsx("button", { type: "button", disabled: disabled || idx === effective.length - 1,
									title: "下移", style: arrowBtn, onClick: (e) => move(m.cmd, 1, e), children: "↓" }),
							] }) : null,
						] });
					}),
				] }) : null,
			] });
		}

		function FieldControl(props) {
			const { field, value, disabled, onChange } = props;
			if (field.type === "commands") {
				return jsx(MenuCommandsControl, { value, disabled, onChange });
			}
			if (field.type === "select") {
				const fallback = field.fallback === undefined ? "" : field.fallback;
				return jsx("select", {
					value: value === undefined || value === null ? fallback : value,
					disabled,
					style: { width: "240px", padding: "6px 8px", fontSize: "13px",
						border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
						background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)" },
					onChange: (e) => onChange(e.target.value),
					children: (field.options || []).map((o) =>
						jsx("option", { key: o.value, value: o.value, children: o.label })),
				});
			}
			if (field.type === "number") {
				const min = field.min === undefined ? 1 : field.min;
				const max = field.max === undefined ? 120 : field.max;
				const step = field.step === undefined ? 1 : field.step;
				const fallback = field.fallback === undefined ? min : field.fallback;
				return jsx("input", {
					type: "number",
					min, max, step,
					value: value === undefined || value === null ? "" : value,
					disabled,
					style: { width: "120px", padding: "6px 8px", fontSize: "13px" },
					onChange: (e) => {
						const n = Number(e.target.value);
						onChange(Number.isFinite(n) ? n : fallback);
					},
				});
			}
			return jsx(Switch, {
				checked: !!value,
				disabled,
				label: field.label,
				onChange: (next) => onChange(next),
			});
		}

		// ===== 扫码接入企业微信（dsh-im 同款：官方 /ai/qc 二维码授权）=====
		// 先走 DSH 认证连接路由（同源相对路径，带会话 Cookie），404 时回退 companion 端点。
		const QR_ACTIONS = ["start", "poll", "cancel"];
		const COMPANION_BASE = "http://127.0.0.1:18771";
		async function qrRequest(action, body) {
			const payload = JSON.stringify(body || {});
			const bases = ["", COMPANION_BASE];
			let lastErr = null;
			for (let i = 0; i < bases.length; i++) {
				const base = bases[i];
				const url = base
					? `${base}/api/wecom-addons/qr/${action}`
					: `api/wecom-addons/qr/${action}`;
				let response;
				try {
					response = await fetch(url, {
						method: "POST",
						credentials: base ? "omit" : "same-origin",
						cache: "no-store",
						headers: { "content-type": "application/json" },
						body: payload,
					});
				} catch (e) {
					lastErr = new Error("无法连接插件后台，请确认 DSH 仍在运行。");
					continue;
				}
				if (response.status === 404 && i === 0) continue; // 同源路由尚未注册 → 回退 companion
				if (response.status === 401 || response.status === 403) throw new Error("DSH 登录已失效，请刷新页面后重试。");
				let data = null;
				try { data = await response.json(); } catch { /* 非 JSON */ }
				if (!data) {
					if (response.status === 404) { lastErr = new Error("扫码接入端点尚未加载，请重启 DSH 或确认插件已启用。"); continue; }
					throw new Error(`扫码请求失败（HTTP ${response.status}）。`);
				}
				if (data.ok === false && !data.status) throw new Error(data.error || `扫码请求失败（HTTP ${response.status}）。`);
				return data;
			}
			throw lastErr || new Error("扫码接入端点不可用，请确认插件已启用。");
		}
		async function fetchConnectionInfo() {
			try {
				let response = await fetch("api/wecom-addons/qr/info", { credentials: "same-origin", cache: "no-store" });
				if (response.ok) {
					const data = await response.json();
					if (data && data.ok) return data;
				}
			} catch { /* 回退 companion */ }
			try {
				const response = await fetch(`${COMPANION_BASE}/api/wecom-addons/status`, { credentials: "omit", cache: "no-store" });
				if (!response.ok) return null;
				const data = await response.json();
				return {
					ok: true,
					connectionInfo: data.connectionInfo || null,
					connection: data.connection || null,
				};
			} catch { return null; }
		}

		function fmtCountdown(ms) {
			const total = Math.max(0, Math.ceil(ms / 1000));
			const m = Math.floor(total / 60);
			const s = total % 60;
			return `${m}:${s < 10 ? "0" + s : s}`;
		}

		function QrConnectCard() {
			const [phase, setPhase] = React.useState("idle"); // idle|starting|waiting|connected|expired|failed|error
			const [attempt, setAttempt] = React.useState(null);
			const [message, setMessage] = React.useState("");
			const [info, setInfo] = React.useState(null);
			const [now, setNow] = React.useState(() => Date.now());
			const attemptRef = React.useRef(null);
			const phaseRef = React.useRef(phase);
			const pollingRef = React.useRef(false);
			phaseRef.current = phase;

			const refreshInfo = React.useCallback(() => {
				fetchConnectionInfo().then((next) => { if (next) setInfo(next); }).catch(() => { });
			}, []);
			React.useEffect(() => {
				refreshInfo();
				const timer = setInterval(refreshInfo, 5000);
				return () => clearInterval(timer);
			}, [refreshInfo]);

			// 等待扫码期间：每秒刷新倒计时。
			React.useEffect(() => {
				if (phase !== "waiting") return undefined;
				const timer = setInterval(() => setNow(Date.now()), 1000);
				return () => clearInterval(timer);
			}, [phase]);

			const applyResult = React.useCallback((res) => {
				if (!res) return;
				if (res.status === "waiting") {
					if (res.error) setMessage(res.error);
					return;
				}
				if (res.status === "binding") {
					setMessage("已扫码，正在保存凭据并绑定…");
					return;
				}
				if (res.status === "connected") {
					setPhase("connected");
					setAttempt((prev) => Object.assign({}, prev || {}, { botId: res.botId, qrDataUrl: "" }));
					setMessage("");
					setTimeout(refreshInfo, 800);
					setTimeout(refreshInfo, 3000);
					setTimeout(refreshInfo, 6000);
					return;
				}
				if (res.status === "expired") {
					setPhase("expired");
					setAttempt((prev) => Object.assign({}, prev || {}, { qrDataUrl: "" }));
					setMessage("二维码已过期，请重新获取。");
					return;
				}
				if (res.status === "failed") {
					setPhase("failed");
					setAttempt((prev) => Object.assign({}, prev || {}, { qrDataUrl: "" }));
					setMessage(res.error || "企业微信授权未通过，请重新扫码。");
					return;
				}
				// missing / cancelled / 未知状态：会话失效，让用户重新获取。
				setPhase("error");
				setAttempt((prev) => Object.assign({}, prev || {}, { qrDataUrl: "" }));
				setMessage(res.error || "二维码会话已失效，请重新获取。");
			}, [refreshInfo]);

			// 等待扫码期间：按二维码会话的 pollIntervalMs 轮询授权结果。
			React.useEffect(() => {
				if (phase !== "waiting" || !attempt || !attempt.attemptId) return undefined;
				const interval = Math.max(2000, Number(attempt.pollIntervalMs) || 3000);
				const tick = () => {
					if (pollingRef.current || phaseRef.current !== "waiting") return;
					const current = attemptRef.current;
					if (!current || !current.attemptId) return;
					pollingRef.current = true;
					qrRequest("poll", { attemptId: current.attemptId })
						.then((res) => applyResult(res))
						.catch((e) => { setMessage(String((e && e.message) || e)); })
						.finally(() => { pollingRef.current = false; });
				};
				const timer = setInterval(tick, interval);
				const first = setTimeout(tick, 1200);
				return () => { clearInterval(timer); clearTimeout(first); };
			}, [phase, attempt && attempt.attemptId, applyResult]);

			// 卸载时取消尚未被扫的二维码会话。
			React.useEffect(() => () => {
				const current = attemptRef.current;
				if (current && current.attemptId && phaseRef.current === "waiting") {
					qrRequest("cancel", { attemptId: current.attemptId }).catch(() => { });
				}
			}, []);

			const startScan = () => {
				if (phase === "starting") return;
				setPhase("starting");
				setMessage("");
				qrRequest("start", {}).then((res) => {
					if (!res || !res.attemptId || !res.qrDataUrl) throw new Error((res && res.error) || "未获取到二维码，请稍后重试。");
					attemptRef.current = res;
					setAttempt(res);
					setNow(Date.now());
					setPhase("waiting");
				}).catch((e) => {
					attemptRef.current = null;
					setAttempt(null);
					setPhase("error");
					setMessage(String((e && e.message) || e));
				});
			};
			const cancelScan = () => {
				const current = attemptRef.current;
				if (current && current.attemptId) {
					qrRequest("cancel", { attemptId: current.attemptId }).catch(() => { });
				}
				attemptRef.current = null;
				setAttempt(null);
				setPhase("idle");
				setMessage("");
			};

			const connInfo = info && info.connectionInfo ? info.connectionInfo : null;
			const connState = info && info.connection && info.connection.state ? info.connection.state : "";
			const phaseBusy = phase === "starting";
			const remaining = attempt && attempt.expiresAt ? attempt.expiresAt - now : 0;

			const primaryBtn = {
				padding: "7px 14px", fontSize: "13px", lineHeight: "20px", cursor: phaseBusy ? "default" : "pointer",
				border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px",
				background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)",
				opacity: phaseBusy ? 0.6 : 1, whiteSpace: "nowrap",
			};
			const hint = { color: "var(--dsw-alias-label-secondary)", marginTop: "6px", fontSize: "12px", lineHeight: "18px" };
			const statusColor = phase === "connected" ? "#1f9d55" : (phase === "expired" || phase === "failed" || phase === "error") ? "#c96a1b" : "var(--dsw-alias-label-secondary)";

			let body = null;
			if (phase === "waiting" && attempt) {
				body = jsxs("div", { style: { display: "flex", gap: "20px", alignItems: "flex-start", marginTop: "14px", flexWrap: "wrap" }, children: [
					jsx("div", { style: { background: "#ffffff", padding: "8px", borderRadius: "10px", border: ".5px solid var(--dsw-alias-border-l2)", flexShrink: 0 }, children:
						jsx("img", { src: attempt.qrDataUrl, alt: "企业微信扫码授权二维码", width: 220, height: 220, style: { display: "block", width: "220px", height: "220px" } }),
					}),
					jsxs("div", { style: { flex: 1, minWidth: "220px" }, children: [
						jsx("div", { style: { fontSize: "14px", lineHeight: "22px", color: "var(--dsw-alias-label-primary)", fontWeight: 600 }, children: "请用企业微信 App 扫码并确认" }),
						jsx("div", { style: hint, children: "打开企业微信 → 右上角「+」→ 扫一扫。确认后这里会自动变成「已连接」，插件随即重载并连上企微。" }),
						jsx("div", { style: Object.assign({}, hint, { marginTop: "10px", fontSize: "13px" }), children: remaining > 0 ? `二维码有效期还剩 ${fmtCountdown(remaining)}` : "二维码已过期，请重新获取。"
						}),
						jsxs("div", { style: { display: "flex", gap: "8px", marginTop: "12px", flexWrap: "wrap" }, children: [
							jsx("button", { type: "button", style: primaryBtn, onClick: startScan, children: "刷新二维码" }),
							jsx("button", { type: "button", style: primaryBtn, onClick: cancelScan, children: "取消" }),
						] }),
						message ? jsx("div", { style: Object.assign({}, hint, { color: "#c96a1b" }), children: message }) : null,
					] }),
				] });
			} else if (phase === "connected") {
				body = jsxs("div", { style: { marginTop: "12px" }, children: [
					jsx("div", { style: { fontSize: "14px", lineHeight: "22px", color: statusColor, fontWeight: 600 }, children:
						attempt && attempt.botId ? `✓ 已绑定企业微信机器人 ${attempt.botId}，正在重载插件并连接…` : "✓ 已扫码绑定，正在重载插件并连接企业微信…",
					}),
					jsx("div", { style: hint, children: "绑定信息已保存到本机（凭据在 DSH 凭据库，非敏感身份在本机 wecom-addons/connection.json）。稍等几秒，或在企微里给机器人发条消息验证。" }),
					jsxs("div", { style: { display: "flex", gap: "8px", marginTop: "12px" }, children: [
						jsx("button", { type: "button", style: primaryBtn, onClick: startScan, children: "重新扫码绑定别的机器人" }),
					] }),
				] });
			} else {
				const errPhase = phase === "expired" || phase === "failed" || phase === "error";
				body = jsxs("div", { style: { marginTop: "12px" }, children: [
					jsxs("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }, children: [
						jsx("button", { type: "button", disabled: phaseBusy, style: Object.assign({}, primaryBtn, { fontWeight: 600 }), onClick: startScan, children: phaseBusy ? "正在获取二维码…" : (errPhase ? "重新获取二维码" : "扫码接入企业微信") }),
						jsx("span", { style: hint, children: "用企业微信 App 扫描二维码即可把这台机器连到你的企微机器人；凭据自动写入 DSH，无需手填 botId / secret。" }),
					] }),
					message ? jsx("div", { style: Object.assign({}, hint, { color: "#c96a1b", marginTop: "8px" }), children: message }) : null,
				] });
			}

			return jsxs("section", { style: Object.assign({}, cardStyle, { padding: "16px 20px" }), children: [
				jsx("div", { style: { fontSize: "13px", fontWeight: 600, lineHeight: "20px", color: "var(--dsw-alias-label-secondary)", letterSpacing: ".02em" }, children: "接入企业微信（扫码 · 换机即用）" }),
				jsx("div", { style: hint, children: connInfo
					? `当前连接：${connInfo.botIdMasked || "未绑定"}（${connInfo.source === "qr" ? "扫码绑定" : "配置文件"}${connInfo.secretRef ? " · 凭据 " + connInfo.secretRef : ""}${connState ? " · 连接 " + connState : ""}）`
					: "当前连接信息读取中…" }),
				body,
			] });
		}

		// 订阅 scope 快照，渲染整张表单。
		function ConfigCard(props) {
			const { t, scope } = props;
			const [snap, setSnap] = React.useState(() => safeSnap(scope));
			React.useEffect(() => {
				if (!scope) return undefined;
				const update = () => setSnap(safeSnap(scope));
				update();
				return scope.subscribe(update);
			}, [scope]);

			if (props.view === "summary") return t("description");

			const disabled = !snap.writable;
			const value = snap.value || {};

			return jsxs("div", {
				style: { padding: "4px 0 8px" },
				children: [
					jsx(QrConnectCard, { key: "qr-connect" }),
					...GROUPS.map((group) =>
					jsxs("section", {
						key: group.key,
						style: cardStyle,
						children: [
							jsx("div", { style: groupTitleStyle, children: t(group.key) }),
							...group.fields.map((field, idx) =>
								jsx("div", {
									key: field.key,
									style: Object.assign({}, rowStyle, idx === group.fields.length - 1 ? { borderBottom: "none" } : {}),
									children: [
										jsx("div", {
											style: { minWidth: 0 },
											children: [
												jsx("div", { style: titleStyle, children: field.label }),
												jsx("div", { style: hintStyle, children: field.hint }),
											],
										}),
										jsx(FieldControl, {
											field,
											value: value[field.key],
											disabled,
											onChange: (next) => { scope && scope.set(field.key, next); },
										}),
									],
								})
							),
						],
					})
				)],
			});
		}

		function safeSnap(scope) {
			try {
				if (!scope) return { writable: false, status: "unavailable", value: {} };
				const s = scope.getSnapshot();
				return { writable: s.writable, status: s.status, value: s.value || {} };
			} catch {
				return { writable: false, status: "unavailable", value: {} };
			}
		}

		// 所需服务（cordis 客户端 fiber inject）。
		const inject = ["slots", "locale", "configForms"];

		// 注册浏览器半边：绑定字典、绑定配置 scope，然后注册入口。
		// 关键教训（对照官方 dsh-client-ui-settings-* 源码）：settings.section 是
		// 「导航项」，官方 general/models/plugins 全部「无条件」注册；只有 plugins.item
		// 这类卡片才用 configForms.whileServed 门控。若把 section 也门控，host 命名空间
		// 晚到时导航项就永远不出现——这正是上一版侧边栏一直空白的根因。
		//
		//  1) settings.section —— 设置页左侧分段导航（常规/模型/智能体那一列），无条件；
		//  2) plugins.item —— 「侧边栏 → 插件」面板的卡片，用 whileServed 门控并返回 disposer；
		//  3) settings.plugins.tab —— 内置「插件」分区下的标签页（第三方最稳的落点）；
		//  4) plugins.bundle.config —— bundle 详情页配置（key = 包名）。
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "wecom-addons: dictionaries");
			const t = ctx.locale.bind(NS);
			const scope = ctx.configForms.get(ENTRY_ID);

			// 1) 设置页左侧分段导航 —— 必须无条件注册（官方 section 均如此）。
			ctx.slots.inject("settings.section", () =>
				ctx.slots.register({
					name: "settings.section",
					id: ENTRY_ID,              // 与 {only:active} 精确匹配的 key
					order: 50,
					label: () => t("nav"),
					locale: NS,
					inject: () => ({ t, scope }),
				}, ConfigCard)
			);

			// 2) 侧边栏 → 插件面板卡片 —— 官方卡片才用 whileServed，且必须返回 disposer。
			ctx.effect(() => ctx.configForms.whileServed([ENTRY_ID], () => {
				const off = ctx.slots.inject("plugins.item", () =>
					ctx.slots.register({
						name: "plugins.item",
						id: ENTRY_ID,
						order: 50,
						label: () => t("title"),
						locale: NS,
						inject: () => ({ t, scope }),
					}, ConfigCard)
				);
				return off;
			}), "wecom-addons: plugin card");

			// 3) 内置「插件」分区下的标签页（第三方插件的稳妥落点）。
			ctx.slots.inject("settings.plugins.tab", () =>
				ctx.slots.register({
					name: "settings.plugins.tab",
					id: ENTRY_ID,
					order: 50,
					label: () => t("nav"),
					locale: NS,
					inject: () => ({ t, scope }),
				}, ConfigCard)
			);

			// 4) 插件管理器的 bundle 详情配置（key 必须是 npm 包名）。
			ctx.slots.inject("plugins.bundle.config", () =>
				ctx.slots.register({
					name: "plugins.bundle.config",
					key: PACKAGE_NAME,
					locale: NS,
					inject: () => ({ t, scope }),
				}, ConfigCard)
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
