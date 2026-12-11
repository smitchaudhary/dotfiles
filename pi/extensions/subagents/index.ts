import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { loadConfig } from "./config.ts";
import { SubagentRuntime, type SubagentUpdateDetails } from "./runtime.ts";
import { registerSubagentTools } from "./tools.ts";
import { ROOT_PATH, type SubagentsConfig } from "./types.ts";
import { type AmbientUIState, openSubagentsInspector, updateAmbientUI } from "./ui.ts";

/**
 * Subagents Extension for Pi
 *
 * - Fork-by-default (prompt-cache preserving) + fresh context on demand
 * - Durable disk-backed actors (running -> idle / stopped / failed, lazy reload)
 * - Background push with coalescing; wait_agent is a documented last resort
 * - Capped tree ownership + async hybrid mesh (send_message + passive board)
 * - Config-driven workspace isolation (jj workspaces first, git worktree fallback)
 * - Native usage rollup via pi.appendUsage() + interactive TUI inspector overlay
 */
export default function subagentsExtension(pi: ExtensionAPI) {
	// Load global config up front so tool schemas (e.g. conditional `stop_agent.removeWorkspace`)
	// and keyboard shortcuts are registered statically at startup.
	const initialLoad = loadConfig({
		cwd: process.cwd(),
		isProjectTrusted: false,
	});

	let activeConfig: SubagentsConfig = initialLoad.config;
	const uiState: AmbientUIState = { widgetMode: activeConfig.widgetMode };
	let runtime: SubagentRuntime | undefined;
	let unsubUi: (() => void) | undefined;
	let latestCtx: ExtensionContext | undefined;

	const ensureRuntime = (ctx: ExtensionContext): SubagentRuntime => {
		if (!runtime) {
			runtime = new SubagentRuntime({
				rootPi: pi,
				rootCtx: ctx,
				config: activeConfig,
			});
			unsubUi = runtime.onChange(() => {
				if (latestCtx && runtime) updateAmbientUI(latestCtx, runtime, uiState);
			});
		} else {
			runtime.updateRootContext(ctx);
		}
		return runtime;
	};

	// Proxy adapter so tool definitions registered once during factory load
	// always delegate to the active session's SubagentRuntime instance.
	const runtimeProxy = new Proxy({} as SubagentRuntime, {
		get(_target, prop) {
			if (!runtime) {
				if (!latestCtx) {
					throw new Error("Subagent runtime is not initialized yet (no active session).");
				}
				ensureRuntime(latestCtx);
			}
			const value = (runtime as unknown as Record<PropertyKey, unknown>)[prop];
			return typeof value === "function" ? value.bind(runtime) : value;
		},
	});

	registerSubagentTools(pi, runtimeProxy, ROOT_PATH, activeConfig);

	// Custom TUI renderer for pushed subagent completion / message updates
	pi.registerMessageRenderer<SubagentUpdateDetails>("subagent-update", (message, options, theme) => {
		const updates = message.details?.updates ?? [];
		const { expanded, outputPad } = options;

		if (updates.length === 0) {
			const raw = typeof message.content === "string" ? message.content : "";
			return new Text(theme.fg("muted", raw), outputPad, 0);
		}

		const lines: string[] = [];
		for (const u of updates) {
			const icon =
				u.kind === "failed"
					? theme.fg("error", "✗")
					: u.kind === "message"
						? theme.fg("warning", "✉")
						: theme.fg("success", "✓");
			const header =
				`${icon} ${theme.fg("accent", theme.bold(u.actorPath))} ` +
				theme.fg("muted", `[${u.kind}]`) +
				(u.usageText ? theme.fg("dim", ` (${u.usageText})`) : "");

			if (expanded) {
				lines.push(header);
				lines.push(u.summary);
			} else {
				const preview = u.summary.replace(/\s+/g, " ").trim();
				const clipped = preview.length > 120 ? `${preview.slice(0, 120)}…` : preview;
				lines.push(`${header} ${theme.fg("dim", clipped)}`);
			}
		}

		if (!expanded) {
			lines.push(theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`));
		}

		return new Text(lines.join("\n"), outputPad, 0);
	});

	// Lifecycle hooks
	pi.on("session_start", async (_event, ctx) => {
		latestCtx = ctx;

		// Re-load config with session cwd + actual project trust state
		const loaded = loadConfig({
			cwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
		});
		const prevIsolation = activeConfig.isolation;
		activeConfig = loaded.config;
		uiState.widgetMode = activeConfig.widgetMode;

		// If trusted project config changed isolation mode vs global default, re-register tools
		// once at session_start (before turn 1) so stop_agent's schema matches accurately.
		if (activeConfig.isolation !== prevIsolation) {
			registerSubagentTools(pi, runtimeProxy, ROOT_PATH, activeConfig);
		}

		for (const warning of loaded.warnings) {
			if (ctx.hasUI) ctx.ui.notify(`subagents config: ${warning}`, "warning");
		}

		const rt = ensureRuntime(ctx);
		updateAmbientUI(ctx, rt, uiState);
	});

	pi.on("before_agent_start", (event, ctx) => {
		latestCtx = ctx;
		const rt = ensureRuntime(ctx);
		rt.captureRootSystemPromptOptions(event.systemPromptOptions);
	});

	// Preserve active/idle actor roster & board keys across /compact and auto-compaction
	pi.on("session_compact", (_event, ctx) => {
		latestCtx = ctx;
		if (!runtime) return;
		const roster = runtime.buildCompactionRoster();
		if (!roster) return;
		pi.sendMessage(
			{
				customType: "subagent-roster",
				content: roster,
				display: false,
			},
			{ triggerTurn: false },
		);
	});

	pi.on("session_shutdown", async () => {
		unsubUi?.();
		unsubUi = undefined;
		if (runtime) {
			const rt = runtime;
			runtime = undefined;
			await rt.shutdown();
		}
		latestCtx = undefined;
	});

	// Keyboard shortcut to open the interactive Inspector Overlay (configurable; null disables)
	const shortcutKey = activeConfig.shortcut;
	if (shortcutKey) {
		pi.registerShortcut(shortcutKey, {
			description: "Open subagents inspector overlay",
			handler: async (ctx) => {
				latestCtx = ctx;
				const rt = ensureRuntime(ctx);
				await openSubagentsInspector(ctx, rt, uiState);
				updateAmbientUI(ctx, rt, uiState);
			},
		});
	}

	// Slash command: /agents [collapse|expand|toggle|hide|auto|list|stop <target>|board|config]
	pi.registerCommand("agents", {
		description: "Inspect and manage subagent actors (/agents [collapse|expand|toggle|hide|auto|list|stop|board|config])",
		getArgumentCompletions: (prefix: string) => {
			const base = ["collapse", "expand", "toggle", "hide", "auto", "list", "board", "config", "stop "];
			const actorPaths = runtime ? runtime.store.getAllActors().map((a) => a.path) : [];
			const candidates = prefix.startsWith("stop ")
				? actorPaths.map((p) => `stop ${p}`)
				: [...base, ...actorPaths];
			const items = candidates
				.filter((c) => c.startsWith(prefix))
				.map((c) => ({ value: c, label: c }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const rt = ensureRuntime(ctx);
			const trimmed = args.trim();

			if (!trimmed) {
				await openSubagentsInspector(ctx, rt, uiState);
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			const [sub, ...rest] = trimmed.split(/\s+/);
			const restArg = rest.join(" ").trim();

			if (sub === "collapse") {
				uiState.widgetMode = "collapsed";
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "expand" || sub === "show") {
				uiState.widgetMode = "expanded";
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "hide" || sub === "off") {
				uiState.widgetMode = "hidden";
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "auto") {
				uiState.widgetMode = "auto";
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "toggle") {
				uiState.widgetMode =
					uiState.widgetMode === "collapsed" || uiState.widgetMode === "hidden" ? "expanded" : "collapsed";
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "list") {
				const res = rt.listAgents({ includeStopped: true });
				if (res.actors.length === 0) {
					ctx.ui.notify("No subagents in this session.", "info");
					return;
				}
				const lines = res.actors.map(
					(a) => `${a.path} [${a.status}] (${a.contextMode}${a.model ? ` · ${a.model}` : ""}) ${a.usage.turns}t $${a.usage.cost.toFixed(4)}`,
				);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "stop") {
				if (!restArg) {
					ctx.ui.notify("Usage: /agents stop <actor-path-or-name>", "warning");
					return;
				}
				const res = await rt.stopAgent(ROOT_PATH, { target: restArg, removeWorkspace: false });
				ctx.ui.notify(
					res.ok ? `Stopped: ${res.stopped.join(", ")}` : res.error,
					res.ok ? "info" : "error",
				);
				updateAmbientUI(ctx, rt, uiState);
				return;
			}

			if (sub === "board") {
				const res = rt.boardOp(ROOT_PATH, { action: "read" });
				if (!res.ok) {
					ctx.ui.notify(res.error, "error");
					return;
				}
				const entries = res.entries ?? [];
				if (entries.length === 0) {
					ctx.ui.notify(`Shared board is empty (v${res.version}).`, "info");
					return;
				}
				ctx.ui.notify(
					entries.map((e) => `${e.key} (by ${e.author}): ${e.value.slice(0, 120)}`).join("\n"),
					"info",
				);
				return;
			}

			if (sub === "config") {
				ctx.ui.notify(JSON.stringify({ ...activeConfig, activeWidgetMode: uiState.widgetMode }, null, 2), "info");
				return;
			}

			// Otherwise treat argument as target path to jump directly into the inspector
			const resolved = rt.resolveTargetPath(ROOT_PATH, trimmed);
			await openSubagentsInspector(ctx, rt, uiState, resolved.ok ? resolved.path : undefined);
			updateAmbientUI(ctx, rt, uiState);
		},
	});
}
