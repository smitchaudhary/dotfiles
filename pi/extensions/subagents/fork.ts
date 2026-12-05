import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import {
	CURRENT_SESSION_VERSION,
	type FileEntry,
	getAgentDir,
	type ModelRegistry,
	ModelRuntime,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type { ActorWorkspace, BoardEntry } from "./types.ts";

/**
 * Uniform placeholder result written for every pending tool call in the
 * parent's in-flight assistant turn when forking. Keeping this text identical
 * across sibling forks preserves a byte-identical prompt-cache prefix.
 */
export const FORK_PLACEHOLDER_RESULT = "Subagent forked from this tool call.";

function writeJsonlAtomic(filePath: string, entries: FileEntry[]): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	const body = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
	fs.writeFileSync(tmpPath, body, "utf-8");
	fs.renameSync(tmpPath, filePath);
}

/**
 * Strip `label` entries while re-chaining `parentId` and adjusting any
 * `compaction.firstKeptEntryId` pointers — matching `SessionManager.createBranchedSession`.
 */
export function cloneBranchEntries(branch: readonly SessionEntry[]): SessionEntry[] {
	const out: SessionEntry[] = [];
	const replacementByLabelId = new Map<string, string>();
	const pendingLabelIds: string[] = [];
	let parentId: string | null = null;

	for (const entry of branch) {
		if (entry.type === "label") {
			pendingLabelIds.push(entry.id);
			continue;
		}
		for (const labelId of pendingLabelIds) {
			replacementByLabelId.set(labelId, entry.id);
		}
		pendingLabelIds.length = 0;

		if (entry.type === "compaction") {
			const nextFirstKept =
				entry.firstKeptEntryId === entry.id
					? entry.id
					: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId);
			out.push({
				...entry,
				parentId,
				firstKeptEntryId: nextFirstKept,
			});
		} else {
			out.push({ ...entry, parentId });
		}
		parentId = entry.id;
	}

	return out;
}

/**
 * Close any unresolved tool calls on the trailing assistant message of a forked
 * branch with uniform placeholder `toolResult` entries.
 */
export function appendUniformForkPlaceholders(entries: SessionEntry[]): SessionEntry[] {
	if (entries.length === 0) return entries;

	// Locate the last assistant message entry and track any tool results after it.
	let lastAssistantIdx = -1;
	const resolvedToolCallIds = new Set<string>();

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role === "toolResult") {
			resolvedToolCallIds.add(entry.message.toolCallId);
		} else if (role === "assistant") {
			lastAssistantIdx = i;
			break;
		} else if (role === "user") {
			// Trailing turn is already a user message; nothing unresolved.
			break;
		}
	}

	if (lastAssistantIdx === -1) return entries;

	const assistantEntry = entries[lastAssistantIdx] as SessionMessageEntry;
	const assistantMsg = assistantEntry.message as AssistantMessage;
	const pendingCalls: ToolCall[] = [];
	for (const part of assistantMsg.content) {
		if (part.type === "toolCall" && !resolvedToolCallIds.has(part.id)) {
			pendingCalls.push(part);
		}
	}
	if (pendingCalls.length === 0) return entries;

	const result = [...entries];
	let parentId: string | null = result[result.length - 1]?.id ?? null;
	const existingIds = new Set(result.map((e) => e.id));
	const ts = typeof assistantMsg.timestamp === "number" ? assistantMsg.timestamp : Date.now();
	const isoTs = new Date(ts).toISOString();

	pendingCalls.forEach((call, index) => {
		let id = `fork-tr-${index}`;
		while (existingIds.has(id)) {
			id = `fork-tr-${index}-${crypto.randomBytes(2).toString("hex")}`;
		}
		existingIds.add(id);

		const placeholderEntry: SessionMessageEntry = {
			type: "message",
			id,
			parentId,
			timestamp: isoTs,
			message: {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: FORK_PLACEHOLDER_RESULT }],
				isError: false,
				timestamp: ts,
			},
		};
		result.push(placeholderEntry);
		parentId = id;
	});

	return result;
}

/**
 * Write a forked pi JSONL v3 session file from the parent's active branch.
 */
export function writeForkedSessionFile(options: {
	branchEntries: readonly SessionEntry[];
	targetFile: string;
	targetCwd: string;
	parentSessionFile?: string;
}): string {
	const sessionId = crypto.randomUUID();
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: sessionId,
		timestamp: new Date().toISOString(),
		cwd: options.targetCwd,
		...(options.parentSessionFile ? { parentSession: options.parentSessionFile } : {}),
	};

	const cloned = cloneBranchEntries(options.branchEntries);
	const closed = appendUniformForkPlaceholders(cloned);
	writeJsonlAtomic(options.targetFile, [header, ...closed]);
	return sessionId;
}

/**
 * Initialize an empty pi JSONL v3 session file at an exact path for a fresh actor.
 */
export function writeFreshSessionFile(options: {
	targetFile: string;
	targetCwd: string;
	parentSessionFile?: string;
}): string {
	const sessionId = crypto.randomUUID();
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: sessionId,
		timestamp: new Date().toISOString(),
		cwd: options.targetCwd,
		...(options.parentSessionFile ? { parentSession: options.parentSessionFile } : {}),
	};
	writeJsonlAtomic(options.targetFile, [header]);
	return sessionId;
}

/**
 * Build a child `ModelRuntime` that mirrors every extension-registered provider
 * from the parent's `ModelRegistry` (so custom provider extensions such as
 * `command-code-provider.ts` work automatically inside clean child sessions).
 */
export async function createSyncedModelRuntime(
	parentRegistry: ModelRegistry,
	agentDir?: string,
): Promise<ModelRuntime> {
	const resolvedAgentDir = agentDir ?? getAgentDir();
	const runtime = await ModelRuntime.create({
		authPath: path.join(resolvedAgentDir, "auth.json"),
		modelsPath: path.join(resolvedAgentDir, "models.json"),
		refreshOnCreate: false,
	});

	syncExtensionProvidersIntoRuntime(parentRegistry, runtime);
	return runtime;
}

export function syncExtensionProvidersIntoRuntime(
	parentRegistry: ModelRegistry,
	targetRuntime: ModelRuntime,
): void {
	for (const providerId of parentRegistry.getRegisteredProviderIds()) {
		try {
			const nativeProvider = parentRegistry.getRegisteredNativeProvider(providerId);
			if (nativeProvider) {
				targetRuntime.registerNativeProvider(nativeProvider);
				continue;
			}
			const config = parentRegistry.getRegisteredProviderConfig(providerId);
			if (config) {
				targetRuntime.registerProvider(providerId, config);
			}
		} catch {
			// Do not let one faulty provider block child startup
		}
	}
}

export function formatBoardSummaryForPrompt(entries: readonly BoardEntry[]): string {
	if (entries.length === 0) return "";
	const lines = ["Current shared board entries:"];
	for (const entry of entries) {
		const singleLine = entry.value.replace(/\s+/g, " ").trim();
		const preview = singleLine.length > 180 ? `${singleLine.slice(0, 180)}…` : singleLine;
		lines.push(`- ${entry.key} (by ${entry.author}, v${entry.version}): ${preview}`);
	}
	return lines.join("\n");
}

export function buildForkTaskDirective(options: {
	actorPath: string;
	parentPath: string;
	depth: number;
	maxDepth: number;
	task: string;
	boardEntries: readonly BoardEntry[];
	workspace?: ActorWorkspace;
}): string {
	const headerLines = [
		`[SUBAGENT CONTEXT — YOU ARE ${options.actorPath}, NOT ${options.parentPath}]`,
		`You are a forked subagent spawned by ${options.parentPath} (depth ${options.depth}/${options.maxDepth}).`,
		`Complete ONLY the delegated task below and give a concise, concrete final response — it is automatically pushed back to ${options.parentPath} when your turn ends.`,
		`If you need clarification from ${options.parentPath}, call send_message(target: "parent", message: "...") and stop your turn to wait for a reply.`,
		`Use board for passive shared notes/contracts/file claims (never wakes idle peers), and send_message for direct peer messages (wakes idle peers; avoid empty "thanks/got it" replies).`,
	];

	if (options.workspace) {
		headerLines.push(
			`You are running in an isolated ${options.workspace.vcs} workspace at: ${options.workspace.path} (name: ${options.workspace.name}). Perform all file edits inside this directory.`,
		);
	}

	const boardSummary = formatBoardSummaryForPrompt(options.boardEntries);
	const sections = [headerLines.join("\n")];
	if (boardSummary) sections.push(boardSummary);
	sections.push(`Delegated task:\n${options.task}`);
	return sections.join("\n\n");
}

export function buildFreshTaskPrompt(options: {
	actorPath: string;
	parentPath: string;
	depth: number;
	maxDepth: number;
	task: string;
	boardEntries: readonly BoardEntry[];
	workspace?: ActorWorkspace;
}): string {
	const lines = [
		`[SUBAGENT ${options.actorPath} · parent: ${options.parentPath} · depth ${options.depth}/${options.maxDepth}]`,
		`Your final response is automatically pushed back to ${options.parentPath} when your turn finishes. Be thorough, accurate, and concise.`,
		`Use send_message(target: "parent", ...) and end your turn if you need clarification; use board for passive shared notes/contracts/file claims; avoid empty acknowledgment messages.`,
	];
	if (options.workspace) {
		lines.push(
			`Isolated ${options.workspace.vcs} workspace: ${options.workspace.path} (name: ${options.workspace.name}).`,
		);
	}
	const boardSummary = formatBoardSummaryForPrompt(options.boardEntries);
	const sections = [lines.join("\n")];
	if (boardSummary) sections.push(boardSummary);
	sections.push(`Task:\n${options.task}`);
	return sections.join("\n\n");
}
