import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionToolContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { SubagentRuntime } from "./runtime.ts";
import {
	type ActorSummaryPayload,
	type SubagentsConfig,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Shared TypeBox Output Schemas (for clean `codemode` structuredContent)
// ---------------------------------------------------------------------------

const UsageSchema = Type.Object({
	turns: Type.Number(),
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
	cost: Type.Number(),
	contextTokens: Type.Number(),
});

const WorkspaceInfoSchema = Type.Union([
	Type.Object({
		vcs: StringEnum(["jj", "git"] as const),
		name: Type.String(),
		path: Type.String(),
	}),
	Type.Null(),
]);

const ActorSummarySchema = Type.Object({
	path: Type.String(),
	name: Type.String(),
	parentPath: Type.String(),
	depth: Type.Number(),
	status: StringEnum(["running", "idle", "stopped", "failed"] as const),
	contextMode: StringEnum(["fork", "fresh"] as const),
	model: Type.Union([Type.String(), Type.Null()]),
	thinkingLevel: Type.Union([Type.String(), Type.Null()]),
	cwd: Type.String(),
	workspace: WorkspaceInfoSchema,
	lastActiveTool: Type.Union([Type.String(), Type.Null()]),
	lastSummary: Type.Union([Type.String(), Type.Null()]),
	lastError: Type.Union([Type.String(), Type.Null()]),
	usage: UsageSchema,
});

const SpawnOutputSchema = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
	actor: Type.Optional(ActorSummarySchema),
});

const SendOutputSchema = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
	target: Type.Optional(Type.String()),
	action: Type.Optional(StringEnum(["steered", "queued", "woke", "pushed_to_root"] as const)),
	status: Type.Optional(Type.String()),
});

const WaitOutputSchema = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
	reason: Type.Optional(StringEnum(["completed", "timeout", "aborted", "no_running_targets"] as const)),
	actors: Type.Optional(Type.Array(ActorSummarySchema)),
});

const StopOutputSchema = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
	stopped: Type.Optional(Type.Array(Type.String())),
	removedWorkspaces: Type.Optional(Type.Array(Type.String())),
});

const ListOutputSchema = Type.Object({
	ok: Type.Boolean(),
	liveSlotsUsed: Type.Number(),
	maxLiveSlots: Type.Number(),
	runningCount: Type.Number(),
	maxConcurrent: Type.Number(),
	actors: Type.Array(ActorSummarySchema),
});

const BoardEntrySchema = Type.Object({
	key: Type.String(),
	value: Type.String(),
	author: Type.String(),
	version: Type.Number(),
	updatedAt: Type.Number(),
});

const BoardOutputSchema = Type.Object({
	ok: Type.Boolean(),
	error: Type.Optional(Type.String()),
	version: Type.Number(),
	entry: Type.Optional(BoardEntrySchema),
	entries: Type.Optional(Type.Array(BoardEntrySchema)),
	deleted: Type.Optional(Type.Boolean()),
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function statusIcon(status: string): string {
	switch (status) {
		case "running":
			return "●";
		case "idle":
			return "○";
		case "stopped":
			return "■";
		case "failed":
			return "✗";
		default:
			return "·";
	}
}

function formatCost(cost: number): string {
	if (cost <= 0) return "$0";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function formatActorLine(actor: ActorSummaryPayload): string {
	const parts = [
		`${statusIcon(actor.status)} ${actor.path}`,
		`[${actor.status}]`,
		`(${actor.contextMode}${actor.model ? ` · ${actor.model}` : ""}${actor.thinkingLevel ? `:${actor.thinkingLevel}` : ""})`,
	];
	if (actor.usage.turns > 0) {
		parts.push(`${actor.usage.turns}t ${formatCost(actor.usage.cost)}`);
	}
	if (actor.workspace) {
		parts.push(`[${actor.workspace.vcs}:${actor.workspace.name}]`);
	}
	if (actor.status === "running" && actor.lastActiveTool) {
		parts.push(`— ${actor.lastActiveTool}`);
	} else if (actor.status === "failed" && actor.lastError) {
		parts.push(`— error: ${actor.lastError.slice(0, 140)}`);
	} else if (actor.lastSummary) {
		const preview = actor.lastSummary.replace(/\s+/g, " ").trim();
		parts.push(`— ${preview.length > 140 ? `${preview.slice(0, 140)}…` : preview}`);
	}
	return parts.join(" ");
}

function clampText(text: string): string {
	const truncated = truncateHead(text, {
		maxBytes: DEFAULT_MAX_BYTES - 512,
		maxLines: DEFAULT_MAX_LINES - 4,
	});
	if (!truncated.truncated) return truncated.content;
	return `${truncated.content}\n\n[Output truncated: ${truncated.outputLines}/${truncated.totalLines} lines shown]`;
}

// ---------------------------------------------------------------------------
// Tool Registration (identical 6 static tools on /root and every child)
// ---------------------------------------------------------------------------

export function registerSubagentTools(
	pi: ExtensionAPI,
	runtime: SubagentRuntime,
	callerPath: string,
	config: SubagentsConfig,
): void {
	const workspaceEnabled = config.isolation === "workspace";

	// 1. spawn_agent
	pi.registerTool({
		name: "spawn_agent",
		label: "Spawn Agent",
		description:
			"Spawn a background subagent actor under your path. Returns immediately with a receipt; the actor's final response is pushed back automatically when its turn ends. " +
			`Defaults to context="${config.defaultContext}" (fork clones your conversation, system prompt, tools, and model for prompt-cache reuse; pass context="fresh" for independent reviews, clean scouts, or to override model).`,
		promptSnippet: "Spawn a background subagent actor (fork by default, or fresh context with optional model override)",
		promptGuidelines: [
			"Use spawn_agent for parallelizable, deep, or independent subtasks. Results arrive automatically as a follow-up message when a subagent finishes, so never sleep, poll, or block on wait_agent: keep working on non-overlapping work, or end your turn and let the user keep the conversation going — the completion will wake you.",
			"Use spawn_agent with context='fresh' for independent reviews, clean recon, or when overriding model (provider/id[:thinking]). Omit model when forking to preserve prompt-cache reuse.",
		],
		parameters: Type.Object({
			name: Type.String({
				description: "Short slug for the actor under your path (e.g. 'backend', 'reviewer', 'tests').",
			}),
			task: Type.String({
				description:
					"Task instructions. For fork: concise subtask directive. For fresh: self-contained brief.",
			}),
			context: Type.Optional(
				StringEnum(["fork", "fresh"] as const, {
					description: `Context mode (default "${config.defaultContext}"). "fork" clones parent history & locks model for cache reuse; "fresh" starts clean and allows model override.`,
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"Fresh-only model override in pi format: 'provider/id[:thinking]', unique bare 'id[:thinking]', or ':thinking' (e.g. 'anthropic/claude-haiku-4-5:low'). Rejected on fork.",
				}),
			),
		}),
		outputSchema: SpawnOutputSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const res = await runtime.spawnAgent(callerPath, params, ctx);
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: res.error }],
					structuredContent: { ok: false, error: res.error },
					details: { ok: false, error: res.error },
				};
			}

			const actor = res.actor;
			const lines = [
				`Spawned ${actor.path} (${actor.contextMode}, status: ${actor.status}).`,
				actor.model ? `Model: ${actor.model}${actor.thinkingLevel ? `:${actor.thinkingLevel}` : ""}` : "",
				actor.workspace ? `Workspace (${actor.workspace.vcs}): ${actor.workspace.path}` : "",
				"Running in background; result will be pushed automatically when its turn finishes.",
			].filter(Boolean);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				structuredContent: { ok: true, actor },
				details: { ok: true, actor },
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const mode = args.context ?? config.defaultContext;
			const modelPart = args.model ? theme.fg("dim", ` ${args.model}`) : "";
			const taskPreview =
				typeof args.task === "string"
					? args.task.replace(/\s+/g, " ").trim().slice(0, 68)
					: "";
			text.setText(
				`${theme.fg("toolTitle", theme.bold("spawn_agent"))} ${theme.fg("accent", String(args.name ?? ""))} ` +
					`${theme.fg("muted", `[${mode}]`)}${modelPart}` +
					(taskPreview ? ` ${theme.fg("dim", `— ${taskPreview}${args.task.length > 68 ? "…" : ""}`)}` : ""),
			);
			return text;
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details as { ok?: boolean; error?: string; actor?: ActorSummaryPayload } | undefined;
			if (!details?.ok || !details.actor) {
				return new Text(theme.fg("error", `✗ ${details?.error ?? "spawn failed"}`), 0, 0);
			}
			const a = details.actor;
			let line = `${theme.fg("success", "●")} ${theme.fg("accent", a.path)} ${theme.fg("muted", `(${a.contextMode})`)}`;
			if (a.model) line += theme.fg("dim", ` · ${a.model}${a.thinkingLevel ? `:${a.thinkingLevel}` : ""}`);
			if (a.workspace) line += theme.fg("warning", ` · ${a.workspace.vcs}:${a.workspace.name}`);
			if (expanded) {
				line += `\n${theme.fg("dim", `cwd: ${a.cwd}`)}`;
				line += `\n${theme.fg("dim", `task: ${String(context.args?.task ?? "")}`)}`;
			}
			return new Text(line, 0, 0);
		},
	});

	// 2. send_message
	pi.registerTool({
		name: "send_message",
		label: "Send Message",
		description:
			"Send a message to an existing actor (child, peer, 'parent', or '/root'). " +
			"Wakes an idle/stopped actor (reloading its saved session from disk if needed) or delivers to a running actor ('steer' injects mid-run after current tool calls; 'followup' queues after its current turn). " +
			"Avoid empty acknowledgment replies ('thanks/got it').",
		promptSnippet: "Message, steer, wake, or follow up with an existing subagent actor, peer, or parent",
		promptGuidelines: [
			"Use send_message to follow up with an idle actor, steer a running actor, coordinate directly with a peer, or ask 'parent' a clarifying question (then end your turn to wait for a reply). Do not send empty acknowledgment messages.",
		],
		parameters: Type.Object({
			target: Type.String({
				description: "Canonical path ('/root/backend'), relative child name ('tests'), 'parent', or '/root'.",
			}),
			message: Type.String({
				description: "Message body to deliver.",
			}),
			delivery: Type.Optional(
				StringEnum(["steer", "followup"] as const, {
					description:
						"Delivery mode when target is currently running: 'steer' (default, injects after active tool calls) or 'followup' (queues after current turn). Idle/stopped targets always wake immediately.",
				}),
			),
		}),
		outputSchema: SendOutputSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const res = await runtime.sendMessage(callerPath, params, ctx);
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: res.error }],
					structuredContent: { ok: false, error: res.error },
					details: { ok: false, error: res.error },
				};
			}

			return {
				content: [{ type: "text", text: `Delivered to ${res.target} (${res.action}; status: ${res.status}).` }],
				structuredContent: {
					ok: true,
					target: res.target,
					action: res.action,
					status: res.status,
				},
				details: res,
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const preview =
				typeof args.message === "string"
					? args.message.replace(/\s+/g, " ").trim().slice(0, 64)
					: "";
			const mode = args.delivery ? theme.fg("dim", ` (${args.delivery})`) : "";
			text.setText(
				`${theme.fg("toolTitle", theme.bold("send_message"))} ${theme.fg("accent", String(args.target ?? ""))}${mode}` +
					(preview ? ` ${theme.fg("dim", `"${preview}${args.message.length > 64 ? "…" : ""}"`)}` : ""),
			);
			return text;
		},
		renderResult(result, _options, theme) {
			const details = result.details as
				| { ok?: boolean; error?: string; target?: string; action?: string; status?: string }
				| undefined;
			if (!details?.ok) {
				return new Text(theme.fg("error", `✗ ${details?.error ?? "send failed"}`), 0, 0);
			}
			return new Text(
				`${theme.fg("success", "✓")} ${theme.fg("accent", details.target ?? "")} ${theme.fg("muted", `(${details.action})`)}`,
				0,
				0,
			);
		},
	});

	// 3. wait_agent
	pi.registerTool({
		name: "wait_agent",
		label: "Wait Agent",
		description:
			"Block until subagent actor(s) settle. This is a last resort — completions are pushed to you automatically as a follow-up message, so ending your turn always works and hands control back to the user. " +
			"Only call it when you genuinely cannot proceed without that specific result right now; never call it just to wait around. " +
			"If targets are provided, waits until all specified actors settle; if omitted, waits until any running direct child settles.",
		promptSnippet: "Last-resort blocking wait for subagents (prefer ending your turn — completions arrive automatically)",
		promptGuidelines: [
			"Rarely use wait_agent. Subagents always report back on their own, so the default is to end your turn (the user can keep talking) and be woken by the completion. Block only when the very next step is impossible without that specific result.",
		],
		parameters: Type.Object({
			targets: Type.Optional(
				Type.Array(Type.String(), {
					description: "Specific actor paths or names to wait on (all must settle). Omit to wait for any running child.",
				}),
			),
			timeoutMs: Type.Optional(
				Type.Integer({
					minimum: 1000,
					maximum: 600_000,
					description: "Maximum wait time in milliseconds (default 120000).",
				}),
			),
		}),
		outputSchema: WaitOutputSchema,
		async execute(_toolCallId, params, signal) {
			const res = await runtime.waitAgent(callerPath, params, signal);
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: res.error }],
					structuredContent: { ok: false, error: res.error },
					details: { ok: false, error: res.error },
				};
			}

			const header = `wait_agent ended (${res.reason}):`;
			const body =
				res.actors.length === 0
					? "  (no matching actors)"
					: res.actors
							.map((a) => {
								const summary = a.status === "failed" ? a.lastError : a.lastSummary;
								const detail = summary ? `\n    ${summary.replace(/\n/g, "\n    ")}` : "";
								return `  ${formatActorLine(a)}${detail}`;
							})
							.join("\n");

			return {
				content: [{ type: "text", text: clampText(`${header}\n${body}`) }],
				structuredContent: { ok: true, reason: res.reason, actors: res.actors },
				details: { ok: true, reason: res.reason, actors: res.actors },
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const targets = Array.isArray(args.targets) && args.targets.length > 0 ? args.targets.join(", ") : "any child";
			text.setText(`${theme.fg("toolTitle", theme.bold("wait_agent"))} ${theme.fg("muted", targets)}`);
			return text;
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				return new Text(theme.fg("warning", "⏳ Waiting for subagents..."), 0, 0);
			}
			const details = result.details as
				| { ok?: boolean; error?: string; reason?: string; actors?: ActorSummaryPayload[] }
				| undefined;
			if (!details?.ok) {
				return new Text(theme.fg("error", `✗ ${details?.error ?? "wait failed"}`), 0, 0);
			}
			const actors = details.actors ?? [];
			const lines = [theme.fg("muted", `wait (${details.reason}) — ${actors.length} actor(s)`)];
			const limit = expanded ? actors.length : Math.min(actors.length, 6);
			for (let i = 0; i < limit; i++) {
				lines.push(`  ${formatActorLine(actors[i])}`);
			}
			if (actors.length > limit) {
				lines.push(theme.fg("dim", `  … +${actors.length - limit} more`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	// 4. stop_agent (config-conditional workspace option — static for the session)
	const stopParameters = workspaceEnabled
		? Type.Object({
				target: Type.String({
					description: "Actor path or name to stop (also stops its descendants and releases live slots).",
				}),
				removeWorkspace: Type.Optional(
					Type.Boolean({
						description:
							"If true, also forget/remove the actor's isolated jj/git workspace directory (default false so you can inspect diffs first).",
					}),
				),
			})
		: Type.Object({
				target: Type.String({
					description: "Actor path or name to stop (also stops its descendants and releases live slots).",
				}),
			});

	pi.registerTool({
		name: "stop_agent",
		label: "Stop Agent",
		description: workspaceEnabled
			? "Stop an actor's current turn (and any descendants) and release its live slot. Its saved transcript stays on disk and can still be resumed via send_message unless you also pass removeWorkspace=true to discard its isolated workspace."
			: "Stop an actor's current turn (and any descendants) and release its live slot. Its saved transcript stays on disk and can still be resumed later via send_message.",
		promptSnippet: "Stop a subagent actor (and its subtree) and release its live slot",
		parameters: stopParameters,
		outputSchema: StopOutputSchema,
		async execute(_toolCallId, params) {
			const res = await runtime.stopAgent(callerPath, {
				target: params.target,
				removeWorkspace: workspaceEnabled ? Boolean((params as { removeWorkspace?: boolean }).removeWorkspace) : false,
			});
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: res.error }],
					structuredContent: { ok: false, error: res.error },
					details: { ok: false, error: res.error },
				};
			}

			const parts = [`Stopped: ${res.stopped.join(", ")}.`];
			if (res.removedWorkspaces.length > 0) {
				parts.push(`Removed workspaces: ${res.removedWorkspaces.join(", ")}.`);
			}
			return {
				content: [{ type: "text", text: parts.join(" ") }],
				structuredContent: {
					ok: true,
					stopped: res.stopped,
					removedWorkspaces: res.removedWorkspaces,
				},
				details: res,
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const rm =
				workspaceEnabled && (args as { removeWorkspace?: boolean }).removeWorkspace
					? theme.fg("warning", " [removeWorkspace]")
					: "";
			text.setText(`${theme.fg("toolTitle", theme.bold("stop_agent"))} ${theme.fg("accent", String(args.target ?? ""))}${rm}`);
			return text;
		},
		renderResult(result, _options, theme) {
			const details = result.details as
				| { ok?: boolean; error?: string; stopped?: string[]; removedWorkspaces?: string[] }
				| undefined;
			if (!details?.ok) {
				return new Text(theme.fg("error", `✗ ${details?.error ?? "stop failed"}`), 0, 0);
			}
			const count = details.stopped?.length ?? 0;
			return new Text(
				`${theme.fg("muted", "■")} Stopped ${count} actor(s): ${theme.fg("dim", (details.stopped ?? []).join(", "))}`,
				0,
				0,
			);
		},
	});

	// 5. list_agents
	pi.registerTool({
		name: "list_agents",
		label: "List Agents",
		description:
			"List subagent actors in the current session tree, their statuses, models, usage, and latest summaries. Optionally filter by path prefix or include stopped actors.",
		promptSnippet: "List active or stopped subagent actors in the session tree",
		parameters: Type.Object({
			prefix: Type.Optional(
				Type.String({
					description: "Optional canonical path prefix filter (e.g. '/root/backend').",
				}),
			),
			includeStopped: Type.Optional(
				Type.Boolean({
					description: "Include stopped actors (default true).",
				}),
			),
		}),
		outputSchema: ListOutputSchema,
		async execute(_toolCallId, params) {
			const res = runtime.listAgents({
				prefix: params.prefix,
				includeStopped: params.includeStopped ?? true,
			});

			const header = `Actors (${res.runningCount}/${res.maxConcurrent} running · ${res.liveSlotsUsed}/${res.maxLiveSlots} live slots):`;
			const lines =
				res.actors.length === 0 ? [header, "  (none)"] : [header, ...res.actors.map((a) => `  ${formatActorLine(a)}`)];

			return {
				content: [{ type: "text", text: clampText(lines.join("\n")) }],
				structuredContent: { ok: true, ...res },
				details: { ok: true, ...res },
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const prefix = args.prefix ? ` ${theme.fg("dim", String(args.prefix))}` : "";
			text.setText(`${theme.fg("toolTitle", theme.bold("list_agents"))}${prefix}`);
			return text;
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as
				| { liveSlotsUsed?: number; maxLiveSlots?: number; runningCount?: number; actors?: ActorSummaryPayload[] }
				| undefined;
			const actors = details?.actors ?? [];
			const summary = theme.fg(
				"muted",
				`${actors.length} actor(s) · ${details?.runningCount ?? 0} running · ${details?.liveSlotsUsed ?? 0}/${details?.maxLiveSlots ?? 0} slots`,
			);
			if (!expanded || actors.length === 0) return new Text(summary, 0, 0);
			return new Text([summary, ...actors.map((a) => `  ${formatActorLine(a)}`)].join("\n"), 0, 0);
		},
	});

	// 6. board
	pi.registerTool({
		name: "board",
		label: "Shared Board",
		description:
			"Read or write passive shared notes for the swarm (API contracts, key findings, file-ownership claims). " +
			"Writing to the board NEVER wakes idle actors — other actors see compact append-only delta notices on their next turn.",
		promptSnippet: "Read/write passive shared swarm notes (contracts, findings, file claims; never wakes idle actors)",
		promptGuidelines: [
			"Use board for passive shared facts, contracts, and file-ownership claims across collaborating agents instead of sending FYI messages.",
		],
		parameters: Type.Object({
			action: StringEnum(["read", "write", "delete"] as const, {
				description: "'read' (all keys or one key), 'write' (set key=value), or 'delete' (remove key).",
			}),
			key: Type.Optional(
				Type.String({
					description: "Note key (required for write/delete; optional for read to fetch a single key).",
				}),
			),
			value: Type.Optional(
				Type.String({
					description: "Note value (required for write).",
				}),
			),
		}),
		outputSchema: BoardOutputSchema,
		async execute(_toolCallId, params) {
			const res = runtime.boardOp(callerPath, params);
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: res.error }],
					structuredContent: { ok: false, error: res.error, version: res.version },
					details: res,
				};
			}

			let text: string;
			if (params.action === "write" && res.entry) {
				text = `Board updated: "${res.entry.key}" (v${res.entry.version}, by ${res.entry.author}).`;
			} else if (params.action === "delete") {
				text = res.deleted
					? `Deleted board key "${params.key}" (v${res.version}).`
					: `Board key "${params.key}" did not exist (v${res.version}).`;
			} else if (res.entry) {
				text = `[${res.entry.key}] (v${res.entry.version}, by ${res.entry.author})\n${res.entry.value}`;
			} else {
				const entries = res.entries ?? [];
				text =
					entries.length === 0
						? `Shared board is empty (v${res.version}).`
						: `Shared board (v${res.version}, ${entries.length} entries):\n` +
							entries.map((e) => `## ${e.key} (v${e.version}, by ${e.author})\n${e.value}`).join("\n\n");
			}

			return {
				content: [{ type: "text", text: clampText(text) }],
				structuredContent: {
					ok: true,
					version: res.version,
					...(res.entry ? { entry: res.entry } : {}),
					...(res.entries ? { entries: res.entries } : {}),
					...(res.deleted !== undefined ? { deleted: res.deleted } : {}),
				},
				details: res,
			};
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const keyPart = args.key ? ` ${theme.fg("accent", String(args.key))}` : "";
			text.setText(`${theme.fg("toolTitle", theme.bold("board"))} ${theme.fg("muted", String(args.action ?? ""))}${keyPart}`);
			return text;
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as
				| {
						ok?: boolean;
						error?: string;
						version?: number;
						entry?: { key: string; value: string; author: string; version: number };
						entries?: Array<{ key: string; value: string; author: string; version: number }>;
						deleted?: boolean;
				  }
				| undefined;
			if (!details?.ok) {
				return new Text(theme.fg("error", `✗ ${details?.error ?? "board error"}`), 0, 0);
			}
			if (details.entry) {
				const preview = details.entry.value.replace(/\s+/g, " ").trim();
				const body = expanded ? details.entry.value : preview.length > 80 ? `${preview.slice(0, 80)}…` : preview;
				return new Text(`${theme.fg("accent", details.entry.key)} ${theme.fg("dim", `(v${details.entry.version})`)}: ${body}`, 0, 0);
			}
			if (details.deleted !== undefined) {
				return new Text(theme.fg("muted", details.deleted ? "Deleted board entry" : "Key not found"), 0, 0);
			}
			const count = details.entries?.length ?? 0;
			if (!expanded || count === 0) {
				return new Text(theme.fg("muted", `${count} board entries (v${details.version ?? 0})`), 0, 0);
			}
			return new Text(
				(details.entries ?? [])
					.map((e) => `${theme.fg("accent", e.key)} ${theme.fg("dim", `(by ${e.author})`)}: ${e.value.replace(/\s+/g, " ").slice(0, 100)}`)
					.join("\n"),
				0,
				0,
			);
		},
	});
}
