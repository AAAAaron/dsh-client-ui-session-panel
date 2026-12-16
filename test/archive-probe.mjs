/**
 * 「已归档」页签专项：真实 Chrome + 真宿主路由，只读，不动任何会话。
 *
 * 断言：切到归档视图后 ① 出现归档看板 ② 摘要说的是真实条目数
 * ③ 按工作区分组、卡片有标题与「恢复」按钮 ④ 普通看板的元信息/工具条被隐藏
 * ⑤ 「刷新」仍能回到就绪态 ⑥ 页面没有未捕获异常。
 *
 * 用法：DSH_VERIFY_BASE=http://127.0.0.1:3099 node test/archive-probe.mjs <token> /tmp/archive.png
 * 前置：临时实例 + headless Chrome 开着 CDP（同 browser-check.mjs）。
 */
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const WebSocket = require(process.env.DSH_WS_MODULE || "ws");

const BASE = process.env.DSH_VERIFY_BASE || "http://127.0.0.1:3099";
const TOKEN = process.argv[2];
const outPath = process.argv[3] || "/tmp/archive-panel.png";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const targets = await (await fetch((process.env.DSH_CDP || "http://127.0.0.1:9223") + "/json/list")).json();
const page = targets.find((target) => target.type === "page");
const socket = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((resolve, reject) => {
	socket.once("open", resolve);
	socket.once("error", reject);
});

let nextId = 1;
const pending = new Map();
const pageErrors = [];
socket.on("message", (raw) => {
	const message = JSON.parse(raw.toString());
	if (message.method === "Runtime.exceptionThrown") {
		const details = message.params && message.params.exceptionDetails ? message.params.exceptionDetails : {};
		pageErrors.push((details.exception && details.exception.description) || details.text || "unknown");
	}
	if (message.id !== undefined && pending.has(message.id)) {
		const { resolve, reject } = pending.get(message.id);
		pending.delete(message.id);
		if (message.error) reject(new Error(JSON.stringify(message.error)));
		else resolve(message.result);
	}
});
function send(method, params = {}) {
	const id = nextId++;
	socket.send(JSON.stringify({ id, method, params }));
	return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
async function evaluate(expression) {
	const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
	if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
	return result.result.value;
}
const results = [];
const check = (name, actual, expected) => {
	results.push({ name, ok: JSON.stringify(actual) === JSON.stringify(expected), actual, expected });
};
async function waitFor(expression, timeoutMs = 20000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await evaluate(expression)) return true;
		if (Date.now() > deadline) return false;
		await sleep(250);
	}
}

await send("Page.enable");
await send("Runtime.enable");
await send("Page.navigate", { url: BASE + "/?token=" + TOKEN });
await sleep(8000);
// 关掉首次启动的说明弹窗
await evaluate(`(() => {
  const closer = [...document.querySelectorAll('button')].find((el) => (el.textContent || "").trim() === "继续");
  if (closer) closer.click();
  return true;
})()`);
await sleep(400);
// 每次从「全部会话」开始
await evaluate(`(() => { localStorage.removeItem("dsh.session-panel.filter.v1"); return true; })()`);
await send("Page.reload", { ignoreCache: true });
await sleep(8000);

const opened = await evaluate(`(() => {
  const entry = [...document.querySelectorAll('button,[role="button"],a')]
    .find((el) => (el.textContent || "").trim() === "会话");
  if (entry) entry.click();
  return Boolean(entry);
})()`);
check("左栏「会话」入口能打开面板", opened, true);
await sleep(1200);

const clicked = await evaluate(`(() => {
  const root = document.querySelector('[data-dsh-plugin="session-panel"]');
  const button = root && [...root.querySelectorAll(".dsp-filter-btn")].find((el) => (el.textContent || "").trim() === "已归档");
  if (button) button.click();
  return Boolean(button);
})()`);
check("筛选条里有「已归档」按钮且能点", clicked, true);

check("归档看板出现", await waitFor(`Boolean(document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive'))`), true);
// 宿主半侧要扫一遍归档目录（首次约 4 秒），等摘要从「正在读取…」变成真实条数
check(
	"归档清单读取完成并给出摘要",
	await waitFor(`/共 \\d+ 个已归档会话/.test((document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive-summary') || {}).textContent || "")`, 30000),
	true
);

const summary = await evaluate(`(document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive-summary') || {}).textContent || ""`);
const match = /共 (\d+) 个已归档会话/.exec(summary);
check("摘要给出了真实的归档条数", Boolean(match), true);
const expectedCards = match ? Number(match[1]) : -1;
check("归档条数大于 0（真实主目录里有归档）", expectedCards > 0, true);

const shape = await evaluate(`(() => {
  const root = document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive');
  if (!root) return null;
  const cards = [...root.querySelectorAll(".dsp-card--archived-item")];
  return {
    groups: root.querySelectorAll(".dsp-archive-group").length,
    cards: cards.length,
    withTitle: cards.filter((card) => ((card.querySelector(".dsp-card-title") || {}).textContent || "").trim() !== "").length,
    withRestore: cards.filter((card) => Boolean(card.querySelector(".dsp-archive-restore"))).length,
    hasHideButton: Boolean(root.querySelector(".dsp-archive-head .dsp-btn"))
  };
})()`);
check("卡片数大于 0", shape && shape.cards > 0, true);
check("按工作区分了组", shape && shape.groups > 0, true);
check("卡片数与摘要一致", shape && shape.cards === expectedCards, true);
check("每张卡都有标题", shape && shape.withTitle === shape.cards, true);
check("每张卡都有「恢复」按钮", shape && shape.withRestore === shape.cards, true);
check("有「刷新」按钮", shape && shape.hasHideButton, true);

// 归档视图下普通看板的元信息和工具条（除刷新）应隐藏
const hidden = await evaluate(`(() => {
  const meta = document.querySelector('[data-dsh-plugin="session-panel"] .dsp-meta');
  const tools = document.querySelector('[data-dsh-plugin="session-panel"] .dsp-tools .dsp-btn');
  const styleOf = (el) => (el ? getComputedStyle(el).display : "missing");
  return { meta: styleOf(meta), tools: styleOf(tools) };
})()`);
check("归档视图隐藏了普通看板的元信息", hidden.meta === "none", true);
check("归档视图隐藏了普通看板的工具条按钮", hidden.tools === "none", true);

// 点「刷新」后仍在就绪态
const refreshed = await evaluate(`(() => {
  const head = document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive-head');
  const button = head && head.querySelector("button");
  if (button) button.click();
  return Boolean(button);
})()`);
check("「刷新」按钮可点", refreshed, true);
check("刷新后重新给出摘要", await waitFor(`/共 \\d+ 个已归档会话/.test((document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive-summary') || {}).textContent || "")`, 30000), true);

const shot = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(outPath, Buffer.from(shot.data, "base64"));

// 回「全部会话」，确认还能回到普通看板
await evaluate(`(() => {
  const root = document.querySelector('[data-dsh-plugin="session-panel"]');
  const button = root && [...root.querySelectorAll(".dsp-filter-btn")].find((el) => (el.textContent || "").trim() === "全部会话");
  if (button) button.click();
  return true;
})()`);
await sleep(900);
check("切回「全部会话」后归档看板消失", await evaluate(`document.querySelector('[data-dsh-plugin="session-panel"] .dsp-archive') === null`), true);

// 右栏（侧边栏）里也要能看到归档：点开一个会话 → 打开右侧卡片栏 → 选「归档」
await evaluate(`(() => {
  const cards = [...document.querySelectorAll('[data-dsh-plugin="session-panel"] .dsp-card')];
  const pick = cards.find((card) => !card.classList.contains("is-archived") && !card.classList.contains("is-current"));
  if (pick) pick.click();
  return Boolean(pick);
})()`);
await sleep(2500);

const railButton = await evaluate(`Boolean(document.querySelector('button[aria-label="会话卡片栏"]'))`);
check("对话头部出现「会话卡片栏」按钮", railButton, true);
for (let attempt = 0; attempt < 4; attempt += 1) {
	const visible = await evaluate(
		`(() => [...document.querySelectorAll('[data-dsh-plugin="session-panel-rail"]')].some((n) => n.getBoundingClientRect().width > 0))()`
	);
	if (visible) break;
	await evaluate(`(() => { const b = document.querySelector('button[aria-label="会话卡片栏"]'); if (b) b.click(); return Boolean(b); })()`);
	await sleep(1800);
}
check(
	"右栏里切到「归档」",
	await evaluate(`(() => {
    const rail = [...document.querySelectorAll('[data-dsh-plugin="session-panel-rail"]')].find((n) => n.getBoundingClientRect().width > 0);
    if (!rail) return false;
    const chip = [...rail.querySelectorAll(".dsp-filter-btn")].find((el) => (el.textContent || "").trim() === "归档");
    if (chip) chip.click();
    return Boolean(chip);
  })()`),
	true
);
check(
	"右栏出现归档看板",
	await waitFor(
		`(() => { const rail = [...document.querySelectorAll('[data-dsh-plugin="session-panel-rail"]')].find((n) => n.getBoundingClientRect().width > 0); return Boolean(rail && rail.querySelector(".dsp-archive--compact")); })()`,
		30000
	),
	true
);
check(
	"右栏归档清单读取完成并给出摘要",
	await waitFor(
		`(() => { const rail = [...document.querySelectorAll('[data-dsh-plugin="session-panel-rail"]')].find((n) => n.getBoundingClientRect().width > 0); return Boolean(rail && /共 \\d+ 个已归档会话/.test((rail.querySelector(".dsp-archive-summary") || {}).textContent || "")); })()`,
		30000
	),
	true
);
const railShape = await evaluate(`(() => {
  const all = [...document.querySelectorAll('[data-dsh-plugin="session-panel-rail"]')];
  const rail = all.find((n) => n.getBoundingClientRect().width > 0);
  if (!rail) return { diagnostics: { railCount: all.length, widths: all.map((n) => Math.round(n.getBoundingClientRect().width)) } };
  const cards = [...rail.querySelectorAll(".dsp-card--archived-item")];
  return {
    cards: cards.length,
    withTitle: cards.filter((card) => (card.querySelector(".dsp-card-title") || {}).textContent).length,
    withRestore: cards.filter((card) => card.querySelector(".dsp-archive-restore")).length,
    summary: ((rail.querySelector(".dsp-archive-summary") || {}).textContent || "")
  };
})()`);
if (!(railShape && railShape.cards > 0)) console.error("右栏诊断:", JSON.stringify(railShape));
check("右栏归档卡片数大于 0", railShape && railShape.cards > 0, true);
check("右栏归档卡片都有标题", railShape && railShape.withTitle === railShape.cards, true);
check("右栏归档卡片都有「恢复」按钮", railShape && railShape.withRestore === railShape.cards, true);
check("右栏摘要同样给出真实条数", Boolean(railShape && /共 \d+ 个已归档会话/.test(railShape.summary)), true);

const railShot = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(outPath.replace(/\.png$/, "") + "-rail.png", Buffer.from(railShot.data, "base64"));

check("页面没有未捕获的 JS 异常", pageErrors.length === 0, true);
if (pageErrors.length > 0) console.error("页面异常:", pageErrors.slice(0, 3));

const failed = results.filter((item) => !item.ok);
console.log(JSON.stringify({ summary, results, failed: failed.length, screenshot: outPath }, null, 2));
socket.close();
process.exit(failed.length === 0 ? 0 : 1);
