import type { MainMirrorRecord } from "./memory-payloads.js";

export interface MirrorLike {
	readonly cols: number;
	readonly altScreen: boolean;
	readonly rowsHeld: number;
}

type MirrorEntry = { sessionId: string; mirror: MirrorLike };

export function collectMainMirrors(input: {
	service: MirrorEntry[];
	catalog: MirrorEntry[];
	liveSessionIds: ReadonlySet<string>;
}): {
	records: MainMirrorRecord[];
	expectedMainSessionIds: string[];
	duplicateMirrorIds: string[];
} {
	const adoptedIds = new Set(input.catalog.map((e) => e.sessionId));
	const seen = new Map<string, Set<MirrorLike>>();
	const records: MainMirrorRecord[] = [];
	const duplicates = new Set<string>();
	for (const { sessionId, mirror } of [...input.service, ...input.catalog]) {
		let mirrors = seen.get(sessionId);
		if (!mirrors) {
			mirrors = new Set();
			seen.set(sessionId, mirrors);
		}
		if (mirrors.has(mirror)) continue;
		if (mirrors.size > 0) duplicates.add(sessionId);
		mirrors.add(mirror);
		records.push({
			sessionId,
			rowsHeld: mirror.rowsHeld,
			cols: mirror.cols,
			altScreen: mirror.altScreen,
			live: input.liveSessionIds.has(sessionId),
			adopted: adoptedIds.has(sessionId),
		});
	}
	return {
		records,
		expectedMainSessionIds: [
			...new Set([...input.liveSessionIds, ...adoptedIds]),
		].sort(),
		duplicateMirrorIds: [...duplicates].sort(),
	};
}
