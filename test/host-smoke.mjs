/**
 * 宿主半侧离线冒烟测试：不启动 DSH、不联网、不改真实归档。
 *
 *  A. 只读扫真实 DSH 主目录，确认两类归档都能列出来、标题/cwd/时间能取到；
 *  B. 在 mkdtemp 假主目录里跑「物理归档→恢复」「软归档→恢复」「重复恢复 404」，
 *     并验证标题缓存（改坏日志内容但保持大小与 mtime，仍能取到标题 = 命中缓存）；
 *  C. zstd 帧切分对坏数据安静返回空列表。
 *
 * 运行：DSH_HOME=/path/to/dsh-home node test/host-smoke.mjs
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile, access } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { buildInventory, restoreOne, scanZstdFrames } from "../lib/index.js";

const realHome = process.env.DSH_HOME;
assert.ok(realHome, "请用 DSH_HOME 指向真实的 DSH 主目录");

const registryStub = {
	archivedSessionIds: [],
	unarchiveCalls: [],
	async unarchiveSession(id) {
		this.unarchiveCalls.push(id);
		this.archivedSessionIds = this.archivedSessionIds.filter((item) => item !== id);
	}
};
const ctx = { workspaceRegistry: registryStub };

//#region A. 真实主目录（只读，不写缓存）
const workspaceStore = JSON.parse(readFileSync(path.join(realHome, "storages", "workspace.json"), "utf8"));
registryStub.archivedSessionIds = (workspaceStore.global?.archivedSessionIds ?? []).slice();

const started = Date.now();
const inventory = await buildInventory(ctx);
const elapsed = Date.now() - started;
assert.ok(inventory.items.length > 0, "真实主目录里应该有已归档会话");
assert.ok(inventory.counts.physical > 0, "应该有脚本物理归档的会话");
assert.ok(inventory.counts.soft > 0, "应该有宿主软归档的会话");
assert.equal(inventory.counts.total, inventory.counts.physical + inventory.counts.soft);
assert.equal(inventory.counts.total, inventory.items.length);
assert.ok(
	inventory.items.every((item) => item.kind === "physical" || item.kind === "soft"),
	"kind 只能是 physical / soft"
);
assert.ok(
	inventory.items.every((item) => !item.sessionId.startsWith("session-") && item.sessionId.length > 0),
	"sessionId 应统一去掉 session- 前缀"
);
assert.equal(new Set(inventory.items.map((item) => item.sessionId)).size, inventory.items.length, "同一个会话不该重复出现");

const titled = inventory.items.filter((item) => item.title !== "");
const withCwd = inventory.items.filter((item) => item.cwd !== "");
const physical = inventory.items.filter((item) => item.kind === "physical");
assert.ok(titled.length > inventory.items.length / 2, "多数归档会话应能读出标题，实际 " + titled.length + "/" + inventory.items.length);
assert.ok(withCwd.length > inventory.items.length / 2, "多数归档会话应能读出 cwd，实际 " + withCwd.length + "/" + inventory.items.length);
assert.ok(physical.every((item) => item.sizeBytes > 0), "物理归档项要有体积");
assert.ok(inventory.items.every((item) => item.lastActivity > 0), "每项都要有最后活动时间");
for (let index = 1; index < inventory.items.length; index += 1) {
	assert.ok(inventory.items[index - 1].lastActivity >= inventory.items[index].lastActivity, "清单应按最后活动时间倒序");
}
console.log(
	"真实清单：" + inventory.counts.total + " 个（物理 " + inventory.counts.physical + " / 宿主 " + inventory.counts.soft + "），" +
	"有标题 " + titled.length + "、有 cwd " + withCwd.length + "，耗时 " + elapsed + "ms"
);
console.log("样例：" + inventory.items.slice(0, 3).map((item) => "[" + item.kind + "] " + (item.title || item.sessionId) + " @ " + item.cwd).join(" | "));
//#endregion

//#region B. 假主目录：恢复往返 + 标题缓存
const scratch = await mkdtemp(path.join(tmpdir(), "dsh-panel-archive-"));
const fakeHome = path.join(scratch, "home");
process.env.DSH_HOME = fakeHome;
registryStub.archivedSessionIds = [];
registryStub.unarchiveCalls = [];

const workspaceKey = "--tmp-ws--";
const physicalId = "11111111-2222-3333-4444-555555555555";
const softId = "99999999-8888-7777-6666-555555555555";
const batchDir = path.join(fakeHome, "dsh-session-archive", "2026-10-29-test");
const physicalDir = path.join(batchDir, workspaceKey, "session-" + physicalId);
const softDir = path.join(fakeHome, "sessions", workspaceKey, "session-" + softId);

/** 把若干 JSON 事件写成「一事件一帧」的 zstd 日志，模拟 DSH 的追加写。 */
function writeZstdLog(file, events) {
	const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + "\n", "utf8")));
	return writeFile(file, Buffer.concat(frames));
}

await mkdir(physicalDir, { recursive: true });
const physicalLog = path.join(physicalDir, "session.v4.jsonl.zstd");
await writeZstdLog(physicalLog, [
	{ type: "session", id: "session-" + physicalId, cwd: "/tmp/dsh-demo", createdAt: 1793000000000 },
	{ type: "session/title", data: { title: "改完测试用例" } }
]);
// 把 mtime 钉在整秒：utimes 只能恢复到秒级，后面要拿它验证「同大小同 mtime 命中缓存」
await utimes(physicalLog, 1793000000, 1793000000);
await writeFile(
	path.join(batchDir, "ledger.jsonl"),
	JSON.stringify({
		session: "session-" + physicalId,
		workspace: workspaceKey,
		source: path.join(fakeHome, "sessions", workspaceKey, "session-" + physicalId),
		archived: physicalDir,
		last: 1793000000.0,
		size: 12345,
		files: 1,
		movedAt: "2026-10-29T10:00:00"
	}) + "\n"
);

await mkdir(softDir, { recursive: true });
await writeZstdLog(path.join(softDir, "session.v4.jsonl.zstd"), [
	{ type: "session", id: "session-" + softId, cwd: "/tmp/dsh-demo2", createdAt: 1793100000000 },
	{ type: "session/title", data: { title: "软归档的会话" } }
]);
registryStub.archivedSessionIds = ["session-" + softId];

const before = await buildInventory(ctx);
assert.equal(before.counts.total, 2, "假主目录里应有 1 条物理 + 1 条软归档");
assert.equal(before.counts.physical, 1);
assert.equal(before.counts.soft, 1);
const physicalItem = before.items.find((item) => item.kind === "physical");
assert.equal(physicalItem.sessionId, physicalId);
assert.equal(physicalItem.title, "改完测试用例", "多帧 zstd 日志应能读到标题");
assert.equal(physicalItem.cwd, "/tmp/dsh-demo");
assert.equal(physicalItem.lastActivity, 1793000000 * 1000, "ledger 的 last 是秒，要换算成毫秒");
assert.equal(before.items.find((item) => item.kind === "soft").title, "软归档的会话");

// 缓存文件应落在 storages/ 下
const cacheFile = path.join(fakeHome, "storages", "session-panel-archive-titles.json");
const cacheAfterFirst = JSON.parse(readFileSync(cacheFile, "utf8"));
assert.equal(Object.keys(cacheAfterFirst.sessions).length, 2, "两个会话的标题都应进缓存");

// 保持大小与 mtime，只把日志内容改坏：还能取到标题 = 真的走了缓存
const logStat = await stat(physicalLog);
const garbage = Buffer.alloc(logStat.size, 0x20);
await writeFile(physicalLog, garbage);
await utimes(physicalLog, logStat.atime, logStat.mtime);
const cachedRun = await buildInventory(ctx);
const cachedItem = cachedRun.items.find((item) => item.sessionId === physicalId);
assert.equal(cachedItem.title, "改完测试用例", "大小与 mtime 未变时应命中标题缓存");
// 把真日志放回去，后面的恢复测试要用
await writeZstdLog(physicalLog, [
	{ type: "session", id: "session-" + physicalId, cwd: "/tmp/dsh-demo", createdAt: 1793000000000 },
	{ type: "session/title", data: { title: "改完测试用例" } }
]);
await utimes(physicalLog, 1793000000, 1793000000);

const restoredPhysical = await restoreOne(ctx, "session-" + physicalId);
assert.equal(restoredPhysical.ok, true);
assert.equal(restoredPhysical.kind, "physical");
const restoredDir = path.join(fakeHome, "sessions", workspaceKey, "session-" + physicalId);
await access(restoredDir);
assert.equal(existsSync(physicalDir), false, "恢复后归档目录应消失（是搬走，不是复制）");
assert.match(
	await readFile(path.join(batchDir, "restore-ledger.jsonl"), "utf8"),
	new RegExp("session-" + physicalId),
	"批次目录里应留下恢复记录"
);
assert.deepEqual(registryStub.unarchiveCalls, [], "物理归档不在宿主归档集合里，不该调用取消归档");

const afterPhysical = await buildInventory(ctx);
assert.equal(afterPhysical.counts.total, 1, "物理归档已搬回，清单里只应剩软归档");
assert.equal(afterPhysical.items[0].sessionId, softId);

const restoredSoft = await restoreOne(ctx, softId);
assert.equal(restoredSoft.ok, true);
assert.equal(restoredSoft.kind, "soft");
assert.deepEqual(
	registryStub.unarchiveCalls,
	["session-" + softId],
	"软归档恢复要用集合里原样的 session- 形式调用取消归档（宿主按字符串原样比对）"
);
const afterBoth = await buildInventory(ctx);
assert.equal(afterBoth.counts.total, 0, "两类归档都恢复后清单应为空，实际：" + JSON.stringify(afterBoth.items.map((i) => i.kind + ":" + i.sessionId)));

const duplicated = await restoreOne(ctx, softId);
assert.equal(duplicated.ok, false);
assert.equal(duplicated.status, 404, "重复恢复应报 404，不能假装成功");
const emptyId = await restoreOne(ctx, "");
assert.equal(emptyId.ok, false);
assert.equal(emptyId.status, 400);

await rm(scratch, { recursive: true, force: true });
console.log("恢复往返：物理搬回 + 恢复记录 + 软归档取消标记 + 404/400 全部通过");
console.log("标题缓存：多帧解出标题并落盘，同大小同 mtime 改坏内容后仍命中");
//#endregion

//#region C. 帧切分健壮性
assert.deepEqual(scanZstdFrames(Buffer.from([1, 2, 3, 4])), [], "魔数不对应返回空列表");
assert.deepEqual(scanZstdFrames(Buffer.alloc(0)), []);
assert.deepEqual(scanZstdFrames(Buffer.from([0x88, 0x53, 0x2a, 0x5d])), [], "只有魔数没有帧头应返回空列表");
console.log("帧切分：坏数据安静返回空列表");
//#endregion

console.log("host smoke ok");
