import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type ActorStatus = "running" | "idle" | "stopped" | "failed";
export type ContextMode = "fork" | "fresh";
export type IsolationMode = "shared" | "workspace";
export type VcsPreference = "auto" | "jj" | "git";
export type BuiltinChildExtension = "codemode" | "tool_search" | "mcp";
export type DeliveryMode = "steer" | "followup";
export type WidgetMode = "auto" | "expanded" | "collapsed" | "hidden";

export interface SubagentsConfig {
	/** Default context inheritance mode when `spawn_agent` omits `context`. */
	defaultContext: ContextMode;
	/** Workspace isolation mode (`shared` checkout vs isolated `jj`/`git` workspaces). */
	isolation: IsolationMode;
	/** VCS backend used when `isolation === "workspace"`. */
	vcs: VcsPreference;
	/** Maximum nesting depth (1 = children only, 3 = root -> child -> grandchild -> great-grandchild). */
	maxDepth: number;
	/** Maximum number of live actors (`running` + `idle`) across the session tree. */
	maxLiveSlots: number;
	/** Maximum number of concurrently executing (`running`) actors across the session tree. */
	maxConcurrent: number;
	/** Additional extension file paths to load inside child sessions. */
	childExtensions: string[];
	/** Built-in pi extensions to enable inside child sessions. */
	includeBuiltinsInChildren: BuiltinChildExtension[];
	/** Optional cap on assistant turns per actor run (`null` = unlimited). */
	maxTurnsPerActor: number | null;
	/** Optional USD cost ceiling per actor (`null` = unlimited). */
	maxCostUsd: number | null;
	/** Coalesce window (ms) for batching simultaneous child pushes to /root. */
	pushCoalesceMs: number;
	/** Keyboard shortcut to open the interactive subagent inspector overlay (`null` to disable). */
	shortcut: string | null;
	/**
	 * Ambient widget display mode above the editor:
	 * - `"auto"` (default): shows live (`running`/`idle`/`failed`) actors and collapses to 1 line when all actors are stopped
	 * - `"collapsed"`: always 1 compact summary line
	 * - `"expanded"`: shows all actors including stopped
	 * - `"hidden"`: hides the widget entirely (footer badge + `/agents` still work)
	 */
	widgetMode: WidgetMode;
	/** Maximum actor rows displayed in the ambient widget before truncating. */
	widgetMaxRows: number;
}

export const DEFAULT_CONFIG: SubagentsConfig = {
	defaultContext: "fork",
	isolation: "shared",
	vcs: "auto",
	maxDepth: 3,
	maxLiveSlots: 16,
	maxConcurrent: 8,
	childExtensions: [],
	includeBuiltinsInChildren: ["codemode", "tool_search"],
	maxTurnsPerActor: null,
	maxCostUsd: null,
	pushCoalesceMs: 150,
	shortcut: "ctrl+shift+a",
	widgetMode: "auto",
	widgetMaxRows: 6,
};

export interface ActorUsage {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
}

export function createEmptyUsage(): ActorUsage {
	return {
		turns: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
	};
}

export interface ActorWorkspace {
	vcs: "jj" | "git";
	name: string;
	path: string;
	repoRoot: string;
}

export interface ActorRecord {
	/** Canonical tree path, e.g. `/root/backend` or `/root/backend/tests`. */
	path: string;
	/** Local slug segment under `parentPath`, e.g. `backend`. */
	name: string;
	/** Canonical path of the spawning parent (`/root` or another actor path). */
	parentPath: string;
	/** Depth from `/root` (1 for direct children of `/root`). */
	depth: number;
	status: ActorStatus;
	contextMode: ContextMode;
	/** Initial task given at spawn time. */
	task: string;
	/** Effective `provider/id` model identifier. */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** Effective working directory for this actor. */
	cwd: string;
	/** Populated only when created with workspace isolation. */
	workspace?: ActorWorkspace;
	/** Path to the actor's persisted pi JSONL session file. */
	sessionFile: string;
	createdAt: number;
	updatedAt: number;
	lastSummary?: string;
	lastError?: string;
	lastActiveTool?: string;
	/** Board version last observed by this actor (used for append-only delta notices). */
	lastSeenBoardVersion: number;
	usage: ActorUsage;
}

export interface BoardEntry {
	key: string;
	value: string;
	author: string;
	version: number;
	updatedAt: number;
}

export interface BoardState {
	version: number;
	entries: Record<string, BoardEntry>;
}

export type ActivityKind = "spawn" | "message" | "status" | "board" | "stop" | "human";

export interface ActivityEvent {
	id: string;
	timestamp: number;
	kind: ActivityKind;
	from: string;
	to?: string;
	summary: string;
	detail?: string;
}

export interface TranscriptEntry {
	timestamp: number;
	role: "user" | "assistant" | "tool" | "message" | "system";
	text: string;
	toolName?: string;
	isError?: boolean;
}

export interface ActorSummaryPayload {
	path: string;
	name: string;
	parentPath: string;
	depth: number;
	status: ActorStatus;
	contextMode: ContextMode;
	model: string | null;
	thinkingLevel: string | null;
	cwd: string;
	workspace: { vcs: "jj" | "git"; name: string; path: string } | null;
	lastActiveTool: string | null;
	lastSummary: string | null;
	lastError: string | null;
	usage: ActorUsage;
}

export function toActorSummaryPayload(record: ActorRecord): ActorSummaryPayload {
	return {
		path: record.path,
		name: record.name,
		parentPath: record.parentPath,
		depth: record.depth,
		status: record.status,
		contextMode: record.contextMode,
		model: record.model ?? null,
		thinkingLevel: record.thinkingLevel ?? null,
		cwd: record.cwd,
		workspace: record.workspace
			? {
					vcs: record.workspace.vcs,
					name: record.workspace.name,
					path: record.workspace.path,
				}
			: null,
		lastActiveTool: record.lastActiveTool ?? null,
		lastSummary: record.lastSummary ?? null,
		lastError: record.lastError ?? null,
		usage: { ...record.usage },
	};
}

export const ROOT_PATH = "/root";
export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
