/**
 * 会话总览面板的宿主半侧。
 *
 * 浏览器半侧的「已归档」页签要同时管两类归档会话，而这两类都不在宿主的普通侧栏里：
 *  - 宿主软归档：数据仍留在 `sessions/` 下，只是 id 被写进 `storages/workspace.json`
 *    的 `archivedSessionIds`，于是被所有分组界面过滤掉；
 *  - 脚本物理归档：整个会话目录被搬到 `$DSH_HOME/dsh-session-archive/<批次>/` 下，
 *    宿主连它的存在都看不到，原本只能靠命令行脚本搬回来。
 *
 * 本文件只提供两个路由：
 *  - `GET  /api/dsh-session-panel/archived/inventory` —— 两类归档会话的清单；
 *  - `POST /api/dsh-session-panel/archived/restore` —— 把指定会话恢复回原工作区。
 *
 * 只做「浏览 + 恢复」，**不提供物理删除**：删掉就不可逆，恢复反而随时可做。
 */
import { zstdDecompressSync } from "node:zlib";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const name = "dsh-client-ui-session-panel";
export const inject = ["webServer", "workspaceRegistry"];

const ROUTE_PREFIX = "/api/dsh-session-panel/archived";
/** Zstandard 帧魔数（小端读出）。 */
const ZSTD_MAGIC = 4247762216;
/** 单个会话日志的读取上限：超过就只给元信息，不为标题吃掉几百 MB 内存。 */
const MAX_LOG_BYTES = 24 * 1024 * 1024;
/** 标题缓存：按「文件大小 + 修改时间」失效，避免每次开面板都重解 200 多 MB。 */
const TITLE_CACHE_NAME = "session-panel-archive-titles.json";
/** 读归档日志的并发度。 */
const READ_CONCURRENCY = 8;

//#region 路径与文件
/** 展开路径开头的 ~。 */
function expandHome(value, home) {
	if (value === "~") return home;
	if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
	return value;
}

/**
 * 解析 DSH 主目录：`DSH_HOME` 环境变量优先，否则退回 `~/.dsh`。
 * @param env 进程环境。
 * @param home 平台主目录（测试可注入）。
 * @returns 绝对的 DSH 主目录。
 */
function resolveDshHome(env = process.env, home = homedir()) {
	const raw = env.DSH_HOME;
	if (raw !== undefined && raw.trim() !== "") {
		const expanded = expandHome(raw.trim(), home);
		return path.isAbsolute(expanded) ? expanded : path.join(process.cwd(), expanded);
	}
	return path.join(home, ".dsh");
}

/** 读一个 JSON 文件；缺失或损坏时返回兜底值。 */
async function readJsonFile(file, fallback) {
	try {
		const text = await readFile(file, "utf8");
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

/** 把会话 id 统一成不带 `session-` 前缀的形式。 */
function normalizeSessionId(raw) {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	return trimmed.startsWith("session-") ? trimmed.slice("session-".length) : trimmed;
}

/**
 * 扫描 `sessions/` 建立「会话 id → 目录」索引。
 *
 * 软归档的会话不在宿主列表里，只能靠目录名反查；一次 readdir 就够，不必打开日志。
 * @param sessionsRoot `sessions/` 根目录。
 * @returns id（不带 session- 前缀）到目录绝对路径的映射。
 */
async function indexSessionDirs(sessionsRoot) {
	const index = new Map();
	let workspaces = [];
	try {
		workspaces = await readdir(sessionsRoot, { withFileTypes: true });
	} catch {
		return index;
	}
	for (const workspace of workspaces) {
		if (!workspace.isDirectory()) continue;
		const workspaceDir = path.join(sessionsRoot, workspace.name);
		let children = [];
		try {
			children = await readdir(workspaceDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const child of children) {
			if (!child.isDirectory() || !child.name.startsWith("session-")) continue;
			index.set(child.name.slice("session-".length), path.join(workspaceDir, child.name));
		}
	}
	return index;
}
//#endregion

//#region 从会话日志里取标题
/**
 * 按帧结构切分 Zstandard 日志。
 *
 * Node 的 `zstdDecompressSync` 只解第一帧，而 DSH 每追加一批事件就压成一帧，
 * 所以必须自己按帧头走一遍块链表。结构不完整时返回已识别的帧，不抛错 —— 归档
 * 目录里可能有写到一半的文件，读不出标题也不该让整份清单失败。
 * @param buffer 整个日志文件字节。
 * @returns 完整帧的 [start, end) 列表。
 */
function scanZstdFrames(buffer) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) break;
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
		offset += 4;
		if (offset === buffer.length) break;
		const descriptor = buffer.readUInt8(offset);
		offset += 1;
		if ((descriptor & 24) !== 0) break;
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
		const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < remainingHeaderBytes) break;
		offset += remainingHeaderBytes;
		let torn = false;
		for (;;) {
			if (buffer.length - offset < 3) {
				torn = true;
				break;
			}
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = (blockHeader >>> 1) & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) {
				torn = true;
				break;
			}
			const payloadBytes = blockType === 1 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) {
				torn = true;
				break;
			}
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (torn) break;
		if (checksum) {
			if (buffer.length - offset < 4) break;
			offset += 4;
		}
		frames.push([start, offset]);
	}
	return frames;
}

/**
 * 解出会话日志的全部明文。
 * @param buffer 整个日志文件字节。
 * @returns JSONL 明文（解不开的帧跳过）。
 */
function decodeSessionLog(buffer) {
	const chunks = [];
	for (const frame of scanZstdFrames(buffer)) {
		try {
			chunks.push(zstdDecompressSync(buffer.subarray(frame[0], frame[1])));
		} catch {
			// 单帧坏掉不影响其他帧：标题多半在后面的帧里
		}
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * 从一个会话目录里读出标题与工作目录。
 *
 * 标题取最后一条 `session/title` 事件（用户改名也走这个事件，所以后写的优先）；
 * 工作目录取 `session` 头事件里的 cwd。读不出时返回空串，由调用方兜底展示。
 * @param logPath 会话日志文件路径。
 * @param size 文件字节数。
 * @returns 标题、cwd 与日志修改时间。
 */
async function readSessionFacts(logPath, size) {
	let title = "";
	let cwd = "";
	let text = "";
	if (size > 0 && size <= MAX_LOG_BYTES) {
		try {
			text = decodeSessionLog(await readFile(logPath));
		} catch {
			text = "";
		}
	}
	for (const line of text.split("\n")) {
		if (line === "") continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type === "session/title" && event.data && typeof event.data.title === "string") title = event.data.title;
		else if (event.type === "session" && cwd === "" && typeof event.cwd === "string") cwd = event.cwd;
	}
	let mtimeMs = 0;
	try {
		mtimeMs = (await stat(logPath)).mtimeMs;
	} catch {
		mtimeMs = 0;
	}
	return { title, cwd, mtimeMs };
}
//#endregion

//#region 归档清单
/**
 * 读所有批次的 `ledger.jsonl`。
 *
 * 每行就是一条搬运记录：session / workspace / source / archived / last / size /
 * files / movedAt。后面的批次会覆盖前面的同名记录（同一个会话可能被搬过多次）。
 * @param archiveRoot 归档根目录。
 * @returns 会话 id → 归档记录。
 */
async function readArchiveLedger(archiveRoot) {
	const entries = new Map();
	let batches = [];
	try {
		batches = await readdir(archiveRoot, { withFileTypes: true });
	} catch {
		return entries;
	}
	const batchNames = batches.filter((item) => item.isDirectory()).map((item) => item.name).sort();
	for (const batch of batchNames) {
		const ledgerPath = path.join(archiveRoot, batch, "ledger.jsonl");
		let text;
		try {
			text = await readFile(ledgerPath, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			const id = normalizeSessionId(record.session);
			if (id === "") continue;
			entries.set(id, { ...record, batch, sessionId: id });
		}
	}
	return entries;
}

/** 按并发上限跑一批异步任务，结果按输入顺序返回。 */
async function mapLimit(items, limit, worker) {
	const results = new Array(items.length);
	let cursor = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		for (;;) {
			const index = cursor;
			cursor += 1;
			if (index >= items.length) return;
			results[index] = await worker(items[index], index);
		}
	});
	await Promise.all(runners);
	return results;
}

/** 给一个归档项补上标题、cwd、体积与最后活动时间（带磁盘缓存）。 */
async function enrichItem(item, cache) {
	const logPath = path.join(item.sessionDir, "session.v4.jsonl.zstd");
	let info;
	try {
		info = await stat(logPath);
	} catch {
		info = undefined;
	}
	let title = "";
	let cwd = "";
	if (info !== undefined) {
		if (item.sizeBytes <= 0) item.sizeBytes = info.size;
		if (item.lastActivity <= 0) item.lastActivity = Math.round(info.mtimeMs);
		const cached = cache.sessions[item.sessionId];
		if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
			title = typeof cached.title === "string" ? cached.title : "";
			cwd = typeof cached.cwd === "string" ? cached.cwd : "";
		} else {
			const facts = await readSessionFacts(logPath, info.size);
			title = facts.title;
			cwd = facts.cwd;
			cache.sessions[item.sessionId] = { size: info.size, mtimeMs: info.mtimeMs, title, cwd };
		}
	}
	item.title = title;
	item.cwd = cwd;
	return item;
}

/**
 * 汇总两类归档会话。
 * @param ctx 宿主上下文（用来读 workspaceRegistry 的归档集合）。
 * @returns 归档清单与统计。
 */
async function buildInventory(ctx) {
	const home = resolveDshHome();
	const sessionsRoot = path.join(home, "sessions");
	const archiveRoot = path.join(home, "dsh-session-archive");
	const registry = ctx.workspaceRegistry;
	const archivedIds = new Set(
		Array.isArray(registry === undefined ? undefined : registry.archivedSessionIds)
			? registry.archivedSessionIds.map((id) => normalizeSessionId(String(id)))
			: []
	);

	const cacheFile = path.join(home, "storages", TITLE_CACHE_NAME);
	const storedCache = await readJsonFile(cacheFile, undefined);
	const cache =
		storedCache !== undefined && typeof storedCache === "object" && storedCache.sessions !== undefined && typeof storedCache.sessions === "object"
			? storedCache
			: { version: 1, sessions: {} };

	const dirIndex = await indexSessionDirs(sessionsRoot);
	const ledger = await readArchiveLedger(archiveRoot);
	const items = [];
	const seen = new Set();

	for (const record of ledger.values()) {
		const destDir = path.join(sessionsRoot, String(record.workspace), "session-" + record.sessionId);
		// 已经搬回 sessions/ 的条目不再算归档（恢复是搬移，不写删除记录）
		if (existsSync(destDir)) continue;
		seen.add(record.sessionId);
		items.push({
			sessionId: record.sessionId,
			kind: "physical",
			workspaceKey: String(record.workspace),
			sessionDir: String(record.archived),
			batch: record.batch,
			title: "",
			cwd: "",
			lastActivity: Math.round((Number(record.last) || 0) * 1000),
			sizeBytes: Number(record.size) || 0
		});
	}

	for (const id of archivedIds) {
		if (seen.has(id)) continue;
		const sessionDir = dirIndex.get(id);
		if (sessionDir === undefined) continue;
		seen.add(id);
		items.push({
			sessionId: id,
			kind: "soft",
			workspaceKey: path.basename(path.dirname(sessionDir)),
			sessionDir,
			batch: "",
			title: "",
			cwd: "",
			lastActivity: 0,
			sizeBytes: 0
		});
	}

	await mapLimit(items, READ_CONCURRENCY, (item) => enrichItem(item, cache));

	// 缓存只保留这次见到的会话，避免长期累积
	const keep = new Set(items.map((item) => item.sessionId));
	for (const id of Object.keys(cache.sessions)) {
		if (!keep.has(id)) delete cache.sessions[id];
	}
	await writeCache(cacheFile, cache).catch(() => undefined);

	items.sort((left, right) => right.lastActivity - left.lastActivity);
	const physicalCount = items.filter((item) => item.kind === "physical").length;
	return {
		items,
		counts: {
			total: items.length,
			physical: physicalCount,
			soft: items.length - physicalCount,
			bytes: items.reduce((sum, item) => sum + (item.sizeBytes || 0), 0)
		}
	};
}

/** 原子写标题缓存（先写临时文件再改名）。 */
async function writeCache(file, value) {
	const temp = file + ".tmp";
	await mkdir(path.dirname(file), { recursive: true }).catch(() => undefined);
	await rm(temp, { force: true }).catch(() => undefined);
	await writeFile(temp, JSON.stringify(value), "utf8");
	await rename(temp, file);
}
//#endregion

//#region 恢复
/**
 * 把一个归档会话恢复回原工作区。
 *
 * 物理归档是搬目录：`归档目录 → sessions/<workspace>/session-<id>`，目标已存在就
 * 拒绝，绝不用覆盖来赌。软归档只需要把 id 从归档集合里摘掉，数据本来就在原地。
 * @param ctx 宿主上下文（取 workspaceRegistry）。
 * @param rawSessionId 请求给的会话 id。
 * @returns 结果对象，失败时带 `status` 与 `error`。
 */
async function restoreOne(ctx, rawSessionId) {
	const sessionId = normalizeSessionId(rawSessionId);
	if (sessionId === "") return { ok: false, status: 400, error: "缺少 sessionId" };
	const home = resolveDshHome();
	const sessionsRoot = path.join(home, "sessions");
	const archiveRoot = path.join(home, "dsh-session-archive");
	const registry = ctx.workspaceRegistry;

	const ledger = await readArchiveLedger(archiveRoot);
	const record = ledger.get(sessionId);
	if (record !== undefined) {
		const destDir = path.join(sessionsRoot, String(record.workspace), "session-" + sessionId);
		if (existsSync(destDir)) {
			return { ok: false, status: 409, error: "原位置已经有同名会话目录，先弄清楚哪份要留，再手工处理。" };
		}
		await mkdir(path.dirname(destDir), { recursive: true });
		try {
			await rename(String(record.archived), destDir);
		} catch (error) {
			if (error && error.code === "EXDEV") {
				await cp(String(record.archived), destDir, { recursive: true });
				await rm(String(record.archived), { recursive: true, force: true });
			} else {
				throw error;
			}
		}
		const batchDir = path.dirname(path.dirname(String(record.archived)));
		await appendFile(
			path.join(batchDir, "restore-ledger.jsonl"),
			JSON.stringify({ session: "session-" + sessionId, from: record.archived, to: destDir, restoredAt: new Date().toISOString() }) + "\n"
		).catch(() => undefined);
		// 万一它同时还在宿主归档集合里，一并摘掉（不在就跳过，不做无用的档案写入）
		const stillArchived = findArchivedEntry(registry, sessionId);
		if (stillArchived !== undefined) await registry.unarchiveSession(stillArchived);
		await dropCacheEntry(sessionId).catch(() => undefined);
		return { ok: true, kind: "physical", note: "目录已搬回 sessions/" + record.workspace + "，刷新会话列表就能看到。" };
	}

	// 软归档：只摘标记，数据本来就在 sessions/ 下原地
	const archivedEntry = findArchivedEntry(registry, sessionId);
	if (archivedEntry !== undefined) {
		await registry.unarchiveSession(archivedEntry);
		return { ok: true, kind: "soft", note: "已取消归档标记，会话回到原来的工作区位置。" };
	}
	return { ok: false, status: 404, error: "归档清单里没有这个会话。" };
}

/**
 * 在宿主归档集合里找出这个会话的**原始存储形式**。
 *
 * `workspaceRegistry.archivedSessionIds` 存的是 `session-` 前缀形式（和
 * workspace.json 里一致），而 `unarchiveSession` 是按原样字符串比对的，
 * 传裸 uuid 会静默什么都不做。所以这里做一次归一化匹配，把原样的 id 交回去。
 * @param registry 宿主 workspaceRegistry（可能不存在）。
 * @param sessionId 归一化后的裸 id。
 * @returns 集合里那条原始 id；没有就 undefined。
 */
function findArchivedEntry(registry, sessionId) {
	if (registry === undefined || !Array.isArray(registry.archivedSessionIds)) return undefined;
	return registry.archivedSessionIds.find((id) => normalizeSessionId(String(id)) === sessionId);
}

/** 恢复成功后把这个会话从标题缓存里摘掉。 */
async function dropCacheEntry(sessionId) {
	const home = resolveDshHome();
	const cacheFile = path.join(home, "storages", TITLE_CACHE_NAME);
	const cache = await readJsonFile(cacheFile, undefined);
	if (cache === undefined || cache.sessions === undefined || cache.sessions[sessionId] === undefined) return;
	delete cache.sessions[sessionId];
	await writeCache(cacheFile, cache);
}
//#endregion

//#region HTTP
/** 回一个 JSON 响应。 */
function jsonRes(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(text)
	});
	res.end(text);
}

/** 去掉端口：`127.0.0.1:3080` → `127.0.0.1`，`[::1]:3080` → `::1`。 */
function hostNameOf(header) {
	if (typeof header !== "string") return "";
	if (header.startsWith("[")) {
		const end = header.indexOf("]");
		return end < 0 ? header : header.slice(1, end);
	}
	const colon = header.lastIndexOf(":");
	return colon < 0 ? header : header.slice(0, colon);
}

/** 是否回环地址（含 IPv4 映射形式）。 */
function isLoopbackAddress(address) {
	if (typeof address !== "string") return false;
	const text = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
	return text === "::1" || text === "localhost" || /^127\./.test(text);
}

/**
 * 只服务本机 GUI。
 *
 * 这两个路由能搬动会话目录，属于「改本机数据」的操作；绑定在局域网地址上的
 * 远程访问不该能调用它们，所以 socket 与 Host 头都必须是回环才算过。
 * @param req Node 请求对象。
 * @returns 是否放行。
 */
function isLoopbackRequest(req) {
	const hostName = hostNameOf(req.headers === undefined ? undefined : req.headers.host);
	const localHost = hostName === "localhost" || hostName === "::1" || hostName === "127.0.0.1";
	return localHost && isLoopbackAddress(req.socket === undefined ? undefined : req.socket.remoteAddress);
}

/** 读 JSON 请求体（限 64 KB）。 */
async function readJsonBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > 64 * 1024) throw new Error("请求体过大");
		chunks.push(chunk);
	}
	const text = Buffer.concat(chunks).toString("utf8").trim();
	return text === "" ? {} : JSON.parse(text);
}

/**
 * 生成两个路由。
 * @param ctx 宿主上下文。
 * @returns `WebRoute` 列表。
 */
function makeRoutes(ctx) {
	return [
		{
			kind: "exact",
			path: ROUTE_PREFIX + "/inventory",
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) return jsonRes(res, 403, { ok: false, error: "只允许本机访问" });
				if (req.method !== "GET") return jsonRes(res, 405, { ok: false, error: "只支持 GET" });
				try {
					const inventory = await buildInventory(ctx);
					return jsonRes(res, 200, { ok: true, ...inventory });
				} catch (error) {
					return jsonRes(res, 500, { ok: false, error: error && error.message ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: ROUTE_PREFIX + "/restore",
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) return jsonRes(res, 403, { ok: false, error: "只允许本机访问" });
				if (req.method !== "POST") return jsonRes(res, 405, { ok: false, error: "只支持 POST" });
				let body;
				try {
					body = await readJsonBody(req);
				} catch (error) {
					return jsonRes(res, 400, { ok: false, error: "请求体不是合法 JSON" });
				}
				try {
					const result = await restoreOne(ctx, body.sessionId);
					return jsonRes(res, result.ok ? 200 : result.status || 500, result);
				} catch (error) {
					return jsonRes(res, 500, { ok: false, error: error && error.message ? error.message : String(error) });
				}
			}
		}
	];
}
//#endregion

/**
 * 挂载宿主半侧。
 *
 * 浏览器半侧的「已归档」页签在没有这两个路由时会显示错误提示，而不是让客户端崩掉。
 * @param ctx 宿主根上下文。
 */
export function apply(ctx) {
	ctx.effect(() => {
		const disposers = makeRoutes(ctx).map((route) => ctx.webServer.register(route));
		return () => {
			for (const dispose of disposers) {
				try {
					dispose();
				} catch {
					// 卸载阶段路由可能已经被拆掉，忽略即可
				}
			}
		};
	});
}

// 给离线冒烟测试留的接缝：正常加载时 cordis 只用 name/inject/apply
export { buildInventory, makeRoutes, restoreOne, scanZstdFrames };