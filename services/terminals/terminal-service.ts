import { randomUUID } from "node:crypto";
import pty from "node-pty";
import type { IPty } from "node-pty";
import { TERMINAL_SESSION_ENV_VAR } from "../../shared/contracts/terminal-env.js";
import {
	TERMINAL_SPAWN_COLS,
	TERMINAL_SPAWN_ROWS,
} from "../../shared/constants/terminal-geometry.js";
import type { TerminalSession } from "../../shared/models/terminal-session.js";
import type { AgentAttentionLogger } from "../diagnostics/agent-attention-logger.js";
import type { ShellEventLogInput } from "../diagnostics/shell-event-log-service.js";
import { resolveDefaultShell } from "../platform/default-shell.js";
import { PtyMirror } from "../pty-inspect/pty-mirror.js";
import { OutputBatcher } from "./output-batcher.js";
import { PtyCaptureTee } from "./pty-capture-tee.js";

/**
 * Narrow view of the agent-attention logger the terminal service needs — just
 * `append`. Mirrors `AgentAttentionLoggerLike` in the MCP server so the same
 * singleton (constructed in electron/main/index.ts, threaded via ipc.ts) can
 * be injected without coupling this Electron-agnostic service to the class.
 */
export type AgentAttentionLoggerLike = Pick<AgentAttentionLogger, "append">;

/**
 * Optional from-birth mirror hook (XBP PTY inspect). When supplied, every
 * spawned session gets a headless `PtyMirror` teed off `p.onData`/`resize`
 * from the moment the PTY is created — so a later agent-detection upsert can
 * adopt a mirror that already has the session's full history, with no
 * lossy window between spawn and adoption (spec §6.5/§6.11).
 */
export type TerminalMirrorsHook = {
	onCreate(terminalSessionId: string, mirror: PtyMirror): void;
	onExit(terminalSessionId: string): void;
};

const OUTPUT_BATCH_WINDOW_MS = Number(
	process.env.AI14ALL_TERMINAL_BATCH_MS ?? 16,
);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TerminalEventHandlers = {
	onOutput: (sessionId: string, data: string) => void;
	onExit: (sessionId: string, exitCode: number, signal?: number) => void;
	onState: (sessionId: string, status: TerminalSession["status"]) => void;
	onError: (sessionId: string, message: string) => void;
};

type ActiveTerminalSession = {
	meta: TerminalSession;
	pty: IPty;
};

/** Desktop-owned terminal viewport (cols/rows), tracked independently of
 * whatever geometry is currently applied to the live PTY (resize-on-watch §4). */
export type TerminalGeometry = { cols: number; rows: number };

// ---------------------------------------------------------------------------
// TerminalService
//
// Manages the lifecycle of PTY-backed terminal sessions. The service is
// Electron-agnostic — it communicates outward exclusively through the
// TerminalEventHandlers callbacks supplied at construction time.
// ---------------------------------------------------------------------------
export class TerminalService {
	private readonly sessions = new Map<string, ActiveTerminalSession>();
	private readonly handlers: TerminalEventHandlers;
	private readonly shellEventLog?: { log: (event: ShellEventLogInput) => void };
	private readonly attentionLogger?: AgentAttentionLoggerLike;
	private readonly mirrorsOpt?: TerminalMirrorsHook;
	private readonly captureDir?: string;
	// One mirror per live-or-recently-exited session. `adoptedSessions` marks
	// mirrors the catalog has taken via `takeMirror()`: the service keeps
	// teeing data/resize into them for as long as the PTY lives, and skips
	// disposing them on exit (the catalog owns disposal from that point on).
	private readonly mirrorsBySession = new Map<string, PtyMirror>();
	private readonly adoptedSessions = new Set<string>();
	// Desktop's desired viewport per session, independent of what's currently
	// applied to the live PTY (resize-on-watch §4): seeded from the spawn
	// defaults, updated on every desktop resize() call — even while gated.
	private readonly desktopGeometryBySession = new Map<
		string,
		TerminalGeometry
	>();
	// Sessions a paired phone currently "owns" the viewport of: while present,
	// resize() records the desktop's desired geometry but does not apply it.
	private readonly phoneOwnedSessions = new Set<string>();
	private disposed = false;

	constructor(
		handlers: TerminalEventHandlers,
		shellEventLog?: { log: (event: ShellEventLogInput) => void },
		attentionLogger?: AgentAttentionLoggerLike,
		mirrors?: TerminalMirrorsHook,
		captureDir?: string,
	) {
		this.handlers = handlers;
		this.shellEventLog = shellEventLog;
		this.attentionLogger = attentionLogger;
		this.mirrorsOpt = mirrors;
		this.captureDir = captureDir;
	}

	/**
	 * Best-effort lifecycle diagnostic emit. Never blocks or throws into the
	 * spawn/exit path. `provider` is `null`: this layer spawns a login shell,
	 * not the agent directly, so the running provider is unknown here (same
	 * rationale as the MCP-side null-provider emits).
	 *
	 * The id carried is this service's backend `TerminalSession.id`, emitted as
	 * `terminalSessionId` (NOT `processId`). The renderer `ProcessSession.id`
	 * that classifier/resolution events use is an independent id minted in the
	 * renderer only after `create()` returns, so it is not available here.
	 * Analysts join lifecycle to classifier/resolution by `worktreeId` + time,
	 * and to a concrete `ProcessSession` via its `terminalSessionId` field.
	 */
	private emitLifecycle(
		worktreeId: string,
		terminalSessionId: string,
		state: "active" | "failed",
		exitCode: number | null,
	): void {
		this.attentionLogger
			?.append({
				type: "lifecycle",
				ts: Date.now(),
				worktreeId,
				terminalSessionId,
				provider: null,
				state,
				exitCode,
			})
			.catch(() => {});
	}

	// -----------------------------------------------------------------------
	// create
	// -----------------------------------------------------------------------
	create(
		workspaceId: string,
		worktreeId: string,
		cwd: string,
	): TerminalSession {
		if (this.disposed) {
			throw new Error("Terminal service has been disposed");
		}

		const id = randomUUID();

		this.shellEventLog?.log({
			source: "main",
			event: "terminal-create-start",
			windowId: null,
			data: { workspaceId, worktreeId, cwd },
		});

		const { shell, args } = resolveDefaultShell();

		let p: IPty;
		try {
			p = pty.spawn(shell, args, {
				name: "xterm-256color",
				cols: TERMINAL_SPAWN_COLS,
				rows: TERMINAL_SPAWN_ROWS,
				cwd,
				env: {
					...(process.env as Record<string, string>),
					[TERMINAL_SESSION_ENV_VAR]: id,
				},
			});
		} catch (err: unknown) {
			const meta: TerminalSession = {
				id,
				workspaceId,
				worktreeId,
				cwd,
				status: "error",
				exitCode: null,
			};
			const message =
				err instanceof Error ? err.message : "Failed to spawn PTY";
			this.shellEventLog?.log({
				source: "main",
				event: "terminal-create-failed",
				windowId: null,
				data: { terminalSessionId: id, workspaceId, worktreeId, cwd, message },
			});
			this.emitLifecycle(worktreeId, id, "failed", null);
			this.handlers.onState(id, "error");
			this.handlers.onError(id, message);
			return meta;
		}

		const meta: TerminalSession = {
			id,
			workspaceId,
			worktreeId,
			cwd,
			status: "running",
			exitCode: null,
		};

		this.sessions.set(id, { meta, pty: p });
		this.desktopGeometryBySession.set(id, {
			cols: TERMINAL_SPAWN_COLS,
			rows: TERMINAL_SPAWN_ROWS,
		});

		const mirror = new PtyMirror({
			cols: TERMINAL_SPAWN_COLS,
			rows: TERMINAL_SPAWN_ROWS,
		});
		this.mirrorsBySession.set(id, mirror);
		this.mirrorsOpt?.onCreate(id, mirror);

		// Dev-only raw-byte capture (reflow spec §2). Enqueue is synchronous
		// and self-disabling — it can never block or fail the terminal path.
		const capture = this.captureDir
			? new PtyCaptureTee(this.captureDir, id)
			: null;

		this.emitLifecycle(worktreeId, id, "active", null);

		this.shellEventLog?.log({
			source: "main",
			event: "terminal-create-success",
			windowId: null,
			data: {
				terminalSessionId: id,
				workspaceId,
				worktreeId,
				cwd,
				liveBackendSessionIds: this.listSessions().map((s) => s.id),
			},
		});
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-session-registered",
			windowId: null,
			data: {
				terminalSessionId: id,
				workspaceId,
				worktreeId,
				cwd,
				liveBackendSessionIds: this.listSessions().map((s) => s.id),
			},
		});

		// Broadcast initial state
		if (!this.disposed) {
			this.handlers.onState(id, "running");
		}

		// Forward PTY output through a batcher to bound IPC event rate.
		const batcher = new OutputBatcher(OUTPUT_BATCH_WINDOW_MS, (data) => {
			if (this.disposed) return;
			this.handlers.onOutput(id, data);
		});

		p.onData((data: string) => {
			if (this.disposed) return;
			this.shellEventLog?.log({
				source: "main",
				event: "terminal-output",
				windowId: null,
				data: {
					terminalSessionId: id,
					workspaceId,
					worktreeId,
					text: data,
					hex: Buffer.from(data, "utf8").toString("hex"),
					byteLength: Buffer.byteLength(data, "utf8"),
					truncated: false,
				},
			});
			this.mirrorsBySession.get(id)?.write(data);
			capture?.push(data);
			batcher.push(data);
		});

		// Handle PTY exit
		p.onExit(({ exitCode, signal }) => {
			if (this.disposed) return;
			batcher.drain();
			const session = this.sessions.get(id);
			if (!session) return; // Already cleaned up (e.g. dispose() was called)
			session.meta.status = "exited";
			session.meta.exitCode = exitCode;
			this.shellEventLog?.log({
				source: "main",
				event: "terminal-exit",
				windowId: null,
				reasonKind: "process_exit",
				reason: "pty_exit",
				isExpected: false,
				data: {
					terminalSessionId: id,
					workspaceId,
					worktreeId,
					exitCode,
					signal,
				},
			});
			this.emitLifecycle(
				worktreeId,
				id,
				exitCode && exitCode !== 0 ? "failed" : "active",
				exitCode ?? null,
			);
			this.handlers.onState(id, "exited");
			this.handlers.onExit(id, exitCode, signal);
			this.sessions.delete(id);
			// A mirror never adopted by the catalog (plain shell) is disposed
			// here; an adopted mirror is owned by the catalog from `takeMirror()`
			// onward, which awaits its own drain before tearing it down.
			if (!this.adoptedSessions.has(id)) {
				this.mirrorsBySession.get(id)?.dispose();
			}
			this.mirrorsOpt?.onExit(id);
			// Latent leak fix: both maps grew without bound across the process
			// lifetime — neither entry is needed by this service once the PTY has
			// exited. `takeMirror()` is only ever called with the terminalSessionId
			// of a session that is still live (initial adoption or a rebind onto a
			// NEW terminal), never with an id that has already exited, and
			// `getMirror()` has no caller today; an adopted mirror's own object
			// reference lives on independently inside the catalog's Entry (handed
			// off at `takeMirror()` time), so dropping this service's map entry
			// does not affect the catalog's post-exit drain/disposal.
			this.mirrorsBySession.delete(id);
			this.adoptedSessions.delete(id);
			this.desktopGeometryBySession.delete(id);
			this.phoneOwnedSessions.delete(id);
		});

		return meta;
	}

	// -----------------------------------------------------------------------
	// listSessions — pure read from the sessions Map
	// -----------------------------------------------------------------------
	listSessions(workspaceId?: string): TerminalSession[] {
		const all = [...this.sessions.values()].map((session) => session.meta);
		if (workspaceId !== undefined) {
			return all.filter((session) => session.workspaceId === workspaceId);
		}
		return all;
	}

	// -----------------------------------------------------------------------
	// sendInput
	// -----------------------------------------------------------------------
	sendInput(sessionId: string, data: string): void {
		if (this.disposed) {
			throw new Error("Terminal service has been disposed");
		}
		const session = this.sessions.get(sessionId);
		if (!session) {
			this.shellEventLog?.log({
				source: "main",
				event: "terminal-session-missing",
				windowId: null,
				data: { terminalSessionId: sessionId, operation: "sendInput" },
			});
			throw new Error(`Terminal session not found: ${sessionId}`);
		}
		const { meta } = session;
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-send-input",
			windowId: null,
			data: {
				terminalSessionId: sessionId,
				workspaceId: meta.workspaceId,
				worktreeId: meta.worktreeId,
				text: data,
				hex: Buffer.from(data, "utf8").toString("hex"),
				byteLength: Buffer.byteLength(data, "utf8"),
				truncated: false,
			},
		});
		session.pty.write(data);
	}

	// -----------------------------------------------------------------------
	// writeIfLive — XBP pty-input (child spec §3.1)
	// -----------------------------------------------------------------------

	/**
	 * Atomic "write only if currently live" seam for the XBP pty-input path.
	 * Liveness truth is THIS service's sessions map — the exit handler deletes
	 * the entry synchronously, so presence here means the PTY is writable now.
	 * (The pty-inspect catalog's `live` flag deliberately lags exit while the
	 * mirror drains; it must never gate writes.) Returns false — writing
	 * nothing — for unknown, exited, or disposed sessions; a throw from the
	 * underlying pty.write escapes to the caller (mapped to `internal` there).
	 */
	writeIfLive(sessionId: string, data: string): boolean {
		if (this.disposed) return false;
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		const { meta } = session;
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-pty-input-write",
			windowId: null,
			data: {
				terminalSessionId: sessionId,
				workspaceId: meta.workspaceId,
				worktreeId: meta.worktreeId,
				byteLength: Buffer.byteLength(data, "utf8"),
				truncated: false,
			},
		});
		session.pty.write(data);
		return true;
	}

	// -----------------------------------------------------------------------
	// resize
	// -----------------------------------------------------------------------
	resize(sessionId: string, cols: number, rows: number): void {
		if (this.disposed) {
			return;
		}
		const session = this.sessions.get(sessionId);
		if (!session) {
			return;
		}
		// Desktop desired geometry is tracked even while a phone watch owns the
		// PTY (resize-on-watch §4): the fit-driven request is recorded, not
		// applied, so restore can target the desktop's CURRENT geometry.
		this.desktopGeometryBySession.set(sessionId, { cols, rows });
		const gated = this.phoneOwnedSessions.has(sessionId);
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-resize",
			windowId: null,
			data: { terminalSessionId: sessionId, cols, rows, gated },
		});
		if (gated) return;
		session.pty.resize(cols, rows);
		this.mirrorsBySession.get(sessionId)?.resize(cols, rows);
	}

	// -----------------------------------------------------------------------
	// viewport ownership — resize-on-watch (spec §3/§4)
	// -----------------------------------------------------------------------

	/** Marks/unmarks `sessionId` as owned by a paired phone's watch. While
	 * owned, `resize()` records the desktop's desired geometry but does not
	 * apply it to the PTY — the watch path drives the live viewport instead. */
	setPhoneOwned(sessionId: string, owned: boolean): void {
		if (owned) this.phoneOwnedSessions.add(sessionId);
		else this.phoneOwnedSessions.delete(sessionId);
	}

	/** The desktop's current desired geometry, regardless of what's actually
	 * applied to the live PTY. `undefined` for an unknown/dead session. */
	getDesktopGeometry(sessionId: string): TerminalGeometry | undefined {
		return this.desktopGeometryBySession.get(sessionId);
	}

	/** Watch-path resize (resize-on-watch §2): applies phone geometry to the real
	 * pty + teed mirror without recording it as the desktop's desired geometry. */
	applyWatchResize(sessionId: string, cols: number, rows: number): void {
		if (this.disposed) return;
		const session = this.sessions.get(sessionId);
		if (!session) return;
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-watch-resize",
			windowId: null,
			data: { terminalSessionId: sessionId, cols, rows },
		});
		session.pty.resize(cols, rows);
		this.mirrorsBySession.get(sessionId)?.resize(cols, rows);
	}

	/** Restore (resize-on-watch §3): clears the phone-owned gate and re-applies
	 * the desktop's current desired geometry. Safe no-op for dead sessions. */
	restoreDesktopGeometry(sessionId: string): void {
		this.phoneOwnedSessions.delete(sessionId);
		const desired = this.desktopGeometryBySession.get(sessionId);
		if (!desired) return;
		this.applyWatchResize(sessionId, desired.cols, desired.rows);
	}

	// -----------------------------------------------------------------------
	// mirrors — XBP PTY inspect (spec §6.5/§6.11)
	// -----------------------------------------------------------------------

	/** Plain lookup — does not affect exit-time disposal ownership. */
	getMirror(sessionId: string): PtyMirror | undefined {
		return this.mirrorsBySession.get(sessionId);
	}

	/** Read-only snapshot for memory sampling; no ownership change. */
	memoryMirrors(): Array<{ sessionId: string; mirror: PtyMirror }> {
		return [...this.mirrorsBySession].map(([sessionId, mirror]) => ({
			sessionId,
			mirror,
		}));
	}

	/** Ids of sessions whose PTY is still alive. */
	liveSessionIds(): Set<string> {
		return new Set(this.sessions.keys());
	}

	/**
	 * Adopts the mirror: the service keeps teeing data/resize into it for as
	 * long as the PTY lives, but no longer disposes it on exit — the caller
	 * (the agent PTY catalog) owns disposal from this point on.
	 */
	takeMirror(sessionId: string): PtyMirror | undefined {
		const mirror = this.mirrorsBySession.get(sessionId);
		if (mirror) this.adoptedSessions.add(sessionId);
		return mirror;
	}

	// -----------------------------------------------------------------------
	// stop
	// -----------------------------------------------------------------------
	stop(sessionId: string): void {
		if (this.disposed) {
			return;
		}
		const session = this.sessions.get(sessionId);
		if (!session) {
			return;
		}
		this.shellEventLog?.log({
			source: "main",
			event: "terminal-stop-request",
			windowId: null,
			reasonKind: "user_action",
			reason: "user_stop",
			data: { terminalSessionId: sessionId },
		});
		session.pty.kill();
		// Let the onExit handler handle state update, event emission, and cleanup
	}

	// -----------------------------------------------------------------------
	// dispose — tear down all sessions (for app quit)
	// -----------------------------------------------------------------------
	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		const activeSessions = [...this.sessions.values()];
		this.sessions.clear();
		for (const session of activeSessions) {
			try {
				this.shellEventLog?.log({
					source: "main",
					event: "terminal-dispose",
					windowId: null,
					reasonKind: "backend_cleanup",
					reason: "service_dispose",
					isExpected: false,
					data: {
						terminalSessionId: session.meta.id,
						workspaceId: session.meta.workspaceId,
						worktreeId: session.meta.worktreeId,
					},
				});
				this.shellEventLog?.log({
					source: "main",
					event: "terminal-binding-changed",
					windowId: null,
					reasonKind: "backend_cleanup",
					reason: "service_dispose",
					isExpected: false,
					expectedBecause: null,
					data: {
						terminalSessionId: session.meta.id,
						workspaceId: session.meta.workspaceId,
						worktreeId: session.meta.worktreeId,
					},
				});
				session.pty.kill();
			} catch {
				// Best-effort cleanup; ignore errors on shutdown
			}
			this.desktopGeometryBySession.delete(session.meta.id);
			this.phoneOwnedSessions.delete(session.meta.id);
		}
		this.sessions.clear();
	}
}
