import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
	ActivityEvent,
	ActorRecord,
	BoardEntry,
	BoardState,
	TranscriptEntry,
} from "./types.ts";

interface PersistedRegistry {
	version: 1;
	rootSessionId: string;
	actors: Record<string, ActorRecord>;
}

function sanitizeForFilename(value: string): string {
	const cleaned = value
		.replace(/^\/root\/?/, "")
		.replace(/[^a-zA-Z0-9._-]+/g, "__")
		.replace(/^_+|_+$/g, "");
	return cleaned || "actor";
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
	fs.renameSync(tmpPath, filePath);
}

/**
 * Manages disk persistence for one root pi session under:
 *   `<agentDir>/subagents/<rootSessionId>/`
 * (or a temp directory for ephemeral `--no-session` sessions).
 */
export class SubagentStore {
	readonly baseDir: string;
	readonly sessionsDir: string;
	readonly workspacesDir: string;
	readonly isEphemeral: boolean;

	private readonly registryPath: string;
	private readonly boardPath: string;
	private readonly activityPath: string;
	private readonly rootSessionId: string;

	private actors = new Map<string, ActorRecord>();
	private board: BoardState = { version: 0, entries: {} };
	private activity: ActivityEvent[] = [];

	constructor(options: {
		rootSessionId: string;
		isPersistedSession: boolean;
		agentDir?: string;
		baseDirOverride?: string;
	}) {
		this.rootSessionId = options.rootSessionId;
		this.isEphemeral = !options.isPersistedSession && !options.baseDirOverride;

		if (options.baseDirOverride) {
			this.baseDir = options.baseDirOverride;
		} else if (options.isPersistedSession) {
			const safeId = options.rootSessionId.replace(/[^a-zA-Z0-9._-]+/g, "_");
			this.baseDir = path.join(options.agentDir ?? getAgentDir(), "subagents", safeId);
		} else {
			this.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-"));
		}

		this.sessionsDir = path.join(this.baseDir, "sessions");
		this.workspacesDir = path.join(this.baseDir, "workspaces");
		this.registryPath = path.join(this.baseDir, "registry.json");
		this.boardPath = path.join(this.baseDir, "board.json");
		this.activityPath = path.join(this.baseDir, "activity.jsonl");

		this.loadFromDisk();
	}

	private loadFromDisk(): void {
		// Registry
		if (fs.existsSync(this.registryPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(this.registryPath, "utf-8")) as PersistedRegistry;
				if (parsed && typeof parsed === "object" && parsed.actors && typeof parsed.actors === "object") {
					let mutated = false;
					for (const [actorPath, rawRecord] of Object.entries(parsed.actors)) {
						if (!rawRecord || typeof rawRecord !== "object") continue;
						const record: ActorRecord = { ...rawRecord };
						// Any actor that was "running" in a previous process/reload cannot still be running.
						if (record.status === "running") {
							record.status = "stopped";
							record.lastActiveTool = undefined;
							record.lastError = record.lastError ?? "Interrupted by session reload or restart";
							record.updatedAt = Date.now();
							mutated = true;
						}
						this.actors.set(actorPath, record);
					}
					if (mutated) {
						this.flushRegistry();
					}
				}
			} catch {
				// Start clean on corrupted state rather than crashing session startup
			}
		}

		// Board
		if (fs.existsSync(this.boardPath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(this.boardPath, "utf-8")) as BoardState;
				if (parsed && typeof parsed === "object" && typeof parsed.version === "number" && parsed.entries) {
					this.board = {
						version: parsed.version,
						entries: { ...parsed.entries },
					};
				}
			} catch {
				this.board = { version: 0, entries: {} };
			}
		}

		// Activity log (keep last 400 events in memory)
		if (fs.existsSync(this.activityPath)) {
			try {
				const lines = fs.readFileSync(this.activityPath, "utf-8").split("\n").filter(Boolean);
				const tail = lines.slice(-400);
				for (const line of tail) {
					try {
						const ev = JSON.parse(line) as ActivityEvent;
						if (ev && typeof ev.timestamp === "number" && typeof ev.kind === "string") {
							this.activity.push(ev);
						}
					} catch {
						// Ignore malformed line
					}
				}
			} catch {
				this.activity = [];
			}
		}
	}

	flushRegistry(): void {
		const payload: PersistedRegistry = {
			version: 1,
			rootSessionId: this.rootSessionId,
			actors: Object.fromEntries(this.actors.entries()),
		};
		writeJsonAtomic(this.registryPath, payload);
	}

	private flushBoard(): void {
		writeJsonAtomic(this.boardPath, this.board);
	}

	getSessionFilePath(actorPath: string): string {
		fs.mkdirSync(this.sessionsDir, { recursive: true });
		return path.join(this.sessionsDir, `${sanitizeForFilename(actorPath)}.jsonl`);
	}

	getWorkspaceDirPath(actorPath: string): string {
		fs.mkdirSync(this.workspacesDir, { recursive: true });
		return path.join(this.workspacesDir, sanitizeForFilename(actorPath));
	}

	getActor(actorPath: string): ActorRecord | undefined {
		return this.actors.get(actorPath);
	}

	getAllActors(): ActorRecord[] {
		return Array.from(this.actors.values()).sort((a, b) => {
			if (a.path === b.path) return 0;
			return a.path < b.path ? -1 : 1;
		});
	}

	setActor(record: ActorRecord): void {
		this.actors.set(record.path, record);
		this.flushRegistry();
	}

	updateActor(actorPath: string, mutate: (record: ActorRecord) => void): ActorRecord | undefined {
		const record = this.actors.get(actorPath);
		if (!record) return undefined;
		mutate(record);
		record.updatedAt = Date.now();
		this.flushRegistry();
		return record;
	}

	getBoardState(): BoardState {
		return {
			version: this.board.version,
			entries: { ...this.board.entries },
		};
	}

	getBoardEntry(key: string): BoardEntry | undefined {
		return this.board.entries[key];
	}

	getBoardEntriesSince(sinceVersion: number): BoardEntry[] {
		return Object.values(this.board.entries)
			.filter((entry) => entry.version > sinceVersion)
			.sort((a, b) => a.version - b.version);
	}

	setBoardEntry(key: string, value: string, author: string): BoardEntry {
		const nextVersion = this.board.version + 1;
		const entry: BoardEntry = {
			key,
			value,
			author,
			version: nextVersion,
			updatedAt: Date.now(),
		};
		this.board.version = nextVersion;
		this.board.entries[key] = entry;
		this.flushBoard();
		return entry;
	}

	deleteBoardEntry(key: string): boolean {
		if (!(key in this.board.entries)) return false;
		this.board.version += 1;
		delete this.board.entries[key];
		this.flushBoard();
		return true;
	}

	appendActivity(event: Omit<ActivityEvent, "id" | "timestamp">): ActivityEvent {
		const full: ActivityEvent = {
			id: crypto.randomBytes(4).toString("hex"),
			timestamp: Date.now(),
			...event,
		};
		this.activity.push(full);
		if (this.activity.length > 400) {
			this.activity.splice(0, this.activity.length - 400);
		}
		try {
			fs.mkdirSync(this.baseDir, { recursive: true });
			fs.appendFileSync(this.activityPath, `${JSON.stringify(full)}\n`, "utf-8");
		} catch {
			// Best-effort log
		}
		return full;
	}

	getActivity(limit = 100): ActivityEvent[] {
		return this.activity.slice(-limit);
	}

	/**
	 * Load a readable transcript summary from an actor's persisted JSONL session file.
	 * Useful for inspecting stopped or reloaded actors in the TUI overlay.
	 */
	loadTranscriptFromDisk(actorPath: string, maxEntries = 200): TranscriptEntry[] {
		const record = this.actors.get(actorPath);
		if (!record || !fs.existsSync(record.sessionFile)) return [];

		let rawEntries: SessionEntry[];
		try {
			// NOTE: parseSessionEntries is a public barrel export; loadEntriesFromFile never was
			// (it lives in dist/core/session-manager.js as "exported for testing"), so jiti bound
			// it to undefined and the call below threw into this catch, yielding [].
			rawEntries = parseSessionEntries(fs.readFileSync(record.sessionFile, "utf-8")) as SessionEntry[];
		} catch {
			return [];
		}

		const transcript: TranscriptEntry[] = [];
		for (const raw of rawEntries) {
			if (raw.type === "session") continue;
			const entry = raw as SessionEntry;
			if (entry.type !== "message") continue;
			const msg = entry.message;
			const ts = typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(entry.timestamp) || Date.now();

			if (msg.role === "user") {
				const text = extractTextContent(msg.content);
				if (text) transcript.push({ timestamp: ts, role: "user", text });
			} else if (msg.role === "assistant") {
				for (const part of msg.content) {
					if (part.type === "text" && part.text.trim()) {
						transcript.push({ timestamp: ts, role: "assistant", text: part.text });
					} else if (part.type === "toolCall") {
						transcript.push({
							timestamp: ts,
							role: "tool",
							toolName: part.name,
							text: formatToolPreview(part.name, part.arguments),
						});
					}
				}
			} else if (msg.role === "toolResult") {
				if (msg.isError) {
					const errText = extractTextContent(msg.content);
					transcript.push({
						timestamp: ts,
						role: "tool",
						toolName: msg.toolName,
						isError: true,
						text: `${msg.toolName} error: ${errText.slice(0, 240)}`,
					});
				}
			} else if (msg.role === "custom") {
				const text = typeof msg.content === "string" ? msg.content : extractTextContent(msg.content);
				if (text) transcript.push({ timestamp: ts, role: "message", text });
			}
		}

		return transcript.slice(-maxEntries);
	}

	cleanupEphemeral(): void {
		if (!this.isEphemeral) return;
		try {
			fs.rmSync(this.baseDir, { recursive: true, force: true });
		} catch {
			// Best-effort temp cleanup
		}
	}
}

export function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

export function formatToolPreview(toolName: string, args: unknown): string {
	const obj = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	switch (toolName) {
		case "bash": {
			const cmd = typeof obj.command === "string" ? obj.command.replace(/\s+/g, " ").trim() : "";
			return `$ ${cmd.length > 72 ? `${cmd.slice(0, 72)}…` : cmd}`;
		}
		case "read": {
			const p = typeof obj.path === "string" ? obj.path : "";
			return `read ${p}`;
		}
		case "edit": {
			const p = typeof obj.path === "string" ? obj.path : "";
			return `edit ${p}`;
		}
		case "write": {
			const p = typeof obj.path === "string" ? obj.path : "";
			return `write ${p}`;
		}
		case "spawn_agent": {
			const n = typeof obj.name === "string" ? obj.name : "";
			return `spawn_agent ${n}`;
		}
		case "send_message": {
			const t = typeof obj.target === "string" ? obj.target : "";
			return `send_message -> ${t}`;
		}
		case "board": {
			const a = typeof obj.action === "string" ? obj.action : "";
			const k = typeof obj.key === "string" ? ` ${obj.key}` : "";
			return `board ${a}${k}`;
		}
		default: {
			const raw = JSON.stringify(obj);
			const preview = raw.length > 64 ? `${raw.slice(0, 64)}…` : raw;
			return `${toolName} ${preview}`;
		}
	}
}
