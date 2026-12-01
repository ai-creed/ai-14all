// utilityProcess child shell: wires parentPort <-> the testable core, owning the
// poll timer + SQLite store lifecycle. Electron-only (uses process.parentPort), so
// it is NOT host-Node unit-tested — it is verified via the InsightsHost unit test
// (fake proc) plus the Task 14 e2e build/run. Keep it a thin shell: all analytics
// logic lives in the electron-free, unit-tested createInsightsWorkerCore.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { migrate } from "../../../services/insights/store/schema.js";
import { createInsightsWorkerCore } from "../../../services/insights/insights-worker-core.js";
import { createMemoryMonitor } from "../../../services/insights/memory/memory-monitor.js";
import { runFootprint } from "../../../services/insights/memory/footprint-probe.js";
import { WhisperStoreReader } from "../../../services/plugins/whisper/whisper-store-reader.js";
import type {
	InsightsQuery,
	InsightsWorkerConfig,
	InsightsWorkerToMain,
	MainToInsightsWorker,
} from "../../../services/insights/worker-protocol.js";

// utilityProcess child <-> parent channel. Typed via a cast so we don't depend on
// Electron's ambient process augmentation in the node typecheck project (mirrors
// usage-worker.ts).
const parentPort = (
	process as unknown as {
		parentPort: {
			on(
				event: "message",
				cb: (e: { data: MainToInsightsWorker }) => void,
			): void;
			postMessage(message: InsightsWorkerToMain): void;
		};
	}
).parentPort;

let db: Database.Database | null = null;
let core: ReturnType<typeof createInsightsWorkerCore> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let readOnly = false;
/** Read-only with no usable DB: memory queries get empty answers. */
let noStore = false;

const MIN_MEMORY_USER_VERSION = 4;
// Mirrors ELECTRON_BASELINE_BYTES in memory-queries.ts.
const EMPTY_BASELINE_BYTES = 87_031_808;

function emptyMemoryResult(query: Extract<InsightsQuery, { name: string }>) {
	switch (query.name) {
		case "memoryRuns":
		case "memoryFindings":
			return [];
		case "memorySeries":
			return { points: [], terminals: [], baselineBytes: EMPTY_BASELINE_BYTES };
		case "memoryTypical":
			return query.hours.map(() => null);
		default:
			return undefined;
	}
}

/** Read-only worker: only queries and closeStore are served, never a write. */
function handleReadOnly(msg: MainToInsightsWorker): void {
	if (msg.kind === "query") {
		if (!msg.query.name.startsWith("memory")) {
			parentPort.postMessage({
				kind: "queryError",
				requestId: msg.requestId,
				message: "read-only",
			});
			return;
		}
		if (noStore) {
			parentPort.postMessage({
				kind: "memoryResult",
				requestId: msg.requestId,
				result: emptyMemoryResult(msg.query),
			});
			return;
		}
	}
	if (msg.kind === "closeStore" && noStore) {
		parentPort.postMessage({ kind: "storeClosed", requestId: msg.requestId });
		return;
	}
	if (msg.kind === "query" || msg.kind === "closeStore")
		core?.handleMessage(msg);
}

function bootReadOnly(config: InsightsWorkerConfig): void {
	readOnly = true;
	const path = join(config.userDataDir, "insights", "insights.db");
	if (!existsSync(path)) {
		noStore = true;
		return;
	}
	db = new Database(path, { readonly: true, fileMustExist: true });
	const version = db.pragma("user_version", { simple: true }) as number;
	if (version < MIN_MEMORY_USER_VERSION) {
		db.close();
		db = null;
		noStore = true;
		return;
	}
	core = createInsightsWorkerCore({
		db,
		reader: new WhisperStoreReader(""),
		now: () => Date.now(),
		post: (m) => parentPort.postMessage(m),
	});
}

function boot(config: InsightsWorkerConfig): void {
	if (config.mode === "read-only") {
		bootReadOnly(config);
		return;
	}
	mkdirSync(join(config.userDataDir, "insights"), { recursive: true });
	db = new Database(join(config.userDataDir, "insights", "insights.db"));
	db.pragma("journal_mode = WAL");
	migrate(db);
	const reader = new WhisperStoreReader(config.whisperDbPath ?? "");
	// The core boots the monitor at construction; do not call boot() here.
	core = createInsightsWorkerCore({
		db,
		reader,
		now: () => Date.now(),
		post: (m) => parentPort.postMessage(m),
		memory: createMemoryMonitor({
			db,
			logsDir: join(config.userDataDir, "logs"),
			now: () => Date.now(),
			runFootprint,
			post: (m) => parentPort.postMessage(m),
		}),
	});
	core.tick();
	timer = setInterval(() => core?.tick(), config.pollIntervalMs);
}

parentPort.on("message", (e: { data: MainToInsightsWorker }) => {
	const msg = e.data;
	if (msg.kind === "config") {
		boot(msg.config);
		return;
	}
	if (readOnly) {
		handleReadOnly(msg);
		return;
	}
	// closeStore: stop polling before the core closes the SQLite handle, so no tick
	// can touch a closed db; the core then posts `storeClosed` back to the host.
	if (msg.kind === "closeStore" && timer) {
		clearInterval(timer);
		timer = null;
	}
	core?.handleMessage(msg);
});
