import type {
	ExtensionContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { SubagentRuntime } from "./runtime.ts";
import { type ActorRecord, ROOT_PATH, type WidgetMode } from "./types.ts";

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatCost(cost: number): string {
	if (cost <= 0) return "$0";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

function styledStatusDot(status: ActorRecord["status"], theme: Theme): string {
	switch (status) {
		case "running":
			return theme.fg("warning", "●");
		case "idle":
			return theme.fg("success", "○");
		case "stopped":
			return theme.fg("dim", "■");
		case "failed":
			return theme.fg("error", "✗");
	}
}

interface TreeRow {
	actor: ActorRecord;
	prefix: string;
}

/**
 * Flatten actors into deterministic tree order with box-drawing prefixes.
 */
export function buildActorTreeRows(actors: readonly ActorRecord[]): TreeRow[] {
	const byParent = new Map<string, ActorRecord[]>();
	const knownPaths = new Set(actors.map((a) => a.path));

	for (const actor of actors) {
		const key = actor.parentPath === ROOT_PATH || !knownPaths.has(actor.parentPath) ? ROOT_PATH : actor.parentPath;
		const list = byParent.get(key) ?? [];
		list.push(actor);
		byParent.set(key, list);
	}

	for (const list of byParent.values()) {
		list.sort((a, b) => a.createdAt - b.createdAt || a.path.localeCompare(b.path));
	}

	const rows: TreeRow[] = [];
	const visit = (parentPath: string, indent: string) => {
		const children = byParent.get(parentPath) ?? [];
		children.forEach((child, idx) => {
			const isLast = idx === children.length - 1;
			const branch = isLast ? "└─ " : "├─ ";
			rows.push({ actor: child, prefix: `${indent}${branch}` });
			visit(child.path, `${indent}${isLast ? "   " : "│  "}`);
		});
	};

	visit(ROOT_PATH, "");
	return rows;
}

function formatActorRowText(row: TreeRow, theme: Theme, selected: boolean): string {
	const a = row.actor;
	const dot = styledStatusDot(a.status, theme);
	const isStopped = a.status === "stopped";
	const pathLabel = selected
		? theme.fg("accent", theme.bold(a.path))
		: isStopped
			? theme.fg("dim", a.path)
			: theme.fg("accent", a.path);
	const statusText =
		a.status === "running"
			? theme.fg("warning", "running")
			: a.status === "idle"
				? theme.fg("success", "idle")
				: a.status === "failed"
					? theme.fg("error", "failed")
					: theme.fg("dim", "stopped");

	const metaParts: string[] = [];
	if (a.usage.turns > 0) {
		metaParts.push(`${a.usage.turns}t`);
		metaParts.push(formatCost(a.usage.cost));
	}
	if (a.workspace) {
		metaParts.push(`[${a.workspace.vcs}:${a.workspace.name}]`);
	}
	const meta = metaParts.length > 0 ? ` ${theme.fg("dim", metaParts.join(" · "))}` : "";

	let detail = "";
	if (a.status === "running" && a.lastActiveTool) {
		detail = ` ${theme.fg("dim", "—")} ${theme.fg("muted", a.lastActiveTool)}`;
	} else if (a.status === "failed" && a.lastError) {
		detail = ` ${theme.fg("dim", "—")} ${theme.fg("error", a.lastError.replace(/\s+/g, " ").slice(0, 60))}`;
	} else if (a.lastSummary) {
		const single = a.lastSummary.replace(/\s+/g, " ").trim();
		detail = ` ${theme.fg("dim", `— ${single.length > 56 ? `${single.slice(0, 56)}…` : single}`)}`;
	}

	const marker = selected ? theme.fg("accent", "▸ ") : "  ";
	return `${marker}${theme.fg("dim", row.prefix)}${dot} ${pathLabel} ${statusText}${meta}${detail}`;
}

function padLine(line: string, width: number): string {
	const clipped = truncateToWidth(line, width);
	const gap = Math.max(0, width - visibleWidth(clipped));
	return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

export interface AmbientUIState {
	widgetMode: WidgetMode;
}

const WIDGET_MODE_CYCLE: readonly WidgetMode[] = ["auto", "collapsed", "hidden", "expanded"];

export function nextWidgetMode(current: WidgetMode): WidgetMode {
	const idx = WIDGET_MODE_CYCLE.indexOf(current);
	return WIDGET_MODE_CYCLE[(idx + 1) % WIDGET_MODE_CYCLE.length];
}

function filterActorsForAutoWidget(actors: readonly ActorRecord[]): ActorRecord[] {
	const byPath = new Map(actors.map((a) => [a.path, a]));
	const keep = new Set<string>();
	for (const actor of actors) {
		if (actor.status === "stopped") continue;
		keep.add(actor.path);
		// Retain ancestors so tree hierarchy stays intact if a stopped parent has a live descendant
		let cur = actor.parentPath;
		while (cur && cur !== ROOT_PATH && byPath.has(cur) && !keep.has(cur)) {
			keep.add(cur);
			cur = byPath.get(cur)!.parentPath;
		}
	}
	return actors.filter((a) => keep.has(a.path));
}

function buildHeaderSummary(runtime: SubagentRuntime): string {
	const c = runtime.getCounts();
	const boardCount = Object.keys(runtime.store.getBoardState().entries).length;
	const parts: string[] = [];
	if (c.runningCount > 0) parts.push(`${c.runningCount} running`);
	if (c.idleCount > 0) parts.push(`${c.idleCount} idle`);
	if (c.failedCount > 0) parts.push(`${c.failedCount} failed`);
	if (c.stoppedCount > 0) parts.push(`${c.stoppedCount} stopped`);
	if (boardCount > 0) parts.push(`${boardCount} board`);
	return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Ambient Widget + Footer Status
// ---------------------------------------------------------------------------

export function updateAmbientUI(
	ctx: ExtensionContext,
	runtime: SubagentRuntime,
	uiState: AmbientUIState,
): void {
	if (!ctx.hasUI) return;

	const actors = runtime.store.getAllActors();
	if (actors.length === 0) {
		ctx.ui.setWidget("subagents", undefined);
		ctx.ui.setStatus("subagents", undefined);
		return;
	}

	const counts = runtime.getCounts();
	const badgeParts: string[] = [];
	if (counts.runningCount > 0) badgeParts.push(`${counts.runningCount} run`);
	if (counts.idleCount > 0) badgeParts.push(`${counts.idleCount} idle`);
	if (counts.failedCount > 0) badgeParts.push(`${counts.failedCount} err`);
	if (counts.stoppedCount > 0 && badgeParts.length === 0) badgeParts.push(`${counts.stoppedCount} stopped`);

	ctx.ui.setStatus("subagents", badgeParts.length > 0 ? `subagents: ${badgeParts.join(" · ")}` : undefined);

	if (uiState.widgetMode === "hidden") {
		ctx.ui.setWidget("subagents", undefined);
		return;
	}

	const maxRows = runtime.config.widgetMaxRows;

	// Only render interactive component widget in TUI mode; RPC gets concise plain lines
	if (ctx.mode !== "tui") {
		const summary = buildHeaderSummary(runtime);
		if (uiState.widgetMode === "collapsed") {
			ctx.ui.setWidget("subagents", [`▸ Subagents · ${summary}`]);
			return;
		}
		const visibleActors =
			uiState.widgetMode === "expanded" ? actors : filterActorsForAutoWidget(actors);
		if (visibleActors.length === 0) {
			ctx.ui.setWidget("subagents", [`▸ Subagents · ${summary}`]);
			return;
		}
		const rows = buildActorTreeRows(visibleActors).slice(0, maxRows);
		ctx.ui.setWidget("subagents", [
			`▾ Subagents · ${summary}`,
			...rows.map((r) => `${r.prefix}${r.actor.path} [${r.actor.status}] ${r.actor.lastActiveTool ?? ""}`.trimEnd()),
		]);
		return;
	}

	ctx.ui.setWidget("subagents", (_tui, theme) => ({
		render(width: number): string[] {
			const currentActors = runtime.store.getAllActors();
			if (currentActors.length === 0 || uiState.widgetMode === "hidden") return [];

			const summary = buildHeaderSummary(runtime);
			const visibleActors =
				uiState.widgetMode === "collapsed"
					? []
					: uiState.widgetMode === "expanded"
						? currentActors
						: filterActorsForAutoWidget(currentActors);

			const isCollapsedView = uiState.widgetMode === "collapsed" || visibleActors.length === 0;
			const chevron = theme.fg("dim", isCollapsedView ? "▸ " : "▾ ");
			const headerLeft =
				chevron +
				theme.fg("accent", theme.bold("Subagents")) +
				(summary ? theme.fg("muted", ` · ${summary}`) : "");

			const actionHint = isCollapsedView ? "/agents expand" : "/agents collapse";
			const hint = theme.fg(
				"dim",
				runtime.config.shortcut
					? `[${runtime.config.shortcut} inspect · ${actionHint}]`
					: `[${actionHint}]`,
			);

			if (isCollapsedView) {
				return [truncateToWidth(`${headerLeft}  ${hint}`, width)];
			}

			const rows = buildActorTreeRows(visibleActors);
			const lines: string[] = [truncateToWidth(`${headerLeft}  ${hint}`, width)];
			const shown = Math.min(rows.length, maxRows);
			for (let i = 0; i < shown; i++) {
				lines.push(truncateToWidth(formatActorRowText(rows[i], theme, false), width));
			}
			if (rows.length > shown) {
				lines.push(truncateToWidth(theme.fg("dim", `  … +${rows.length - shown} more (open /agents)`), width));
			}
			return lines;
		},
		invalidate() {},
	}));
}

// ---------------------------------------------------------------------------
// Interactive Inspector Overlay (Tree + Live Transcript + Direct Human Input)
// ---------------------------------------------------------------------------

type InspectorTab = "actors" | "board" | "diff";
type InspectorFocus = "list" | "input";

export async function openSubagentsInspector(
	ctx: ExtensionContext,
	runtime: SubagentRuntime,
	uiState: AmbientUIState,
	initialTargetPath?: string,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("Interactive inspector requires TUI mode. Use `/agents list` instead.", "warning");
		return;
	}

	await ctx.ui.custom<void>(
		(tui: TUI, theme: Theme, _keybindings: KeybindingsManager, done: () => void) => {
			let tab: InspectorTab = "actors";
			let focus: InspectorFocus = "list";
			let selectedIndex = 0;
			let scrollOffset = 0;
			let lastMaxScroll = 0;
			let lastViewportHeight = 12;
			let listTopY = -1;
			let listBottomY = -1;
			let listStartIdx = 0;
			let inputTopY = -1;
			let followEnd = true;
			let statusToast = "";
			let toastTimer: ReturnType<typeof setTimeout> | undefined;
			let diffText = "";
			let diffForPath = "";
			let diffLoading = false;
			let outerFocused = true;

			const input = new Input({
				prompt: "> ",
				placeholder: "Type a message to steer / wake the selected actor (Enter to send, Tab to switch focus)...",
				placeholderStyle: (t) => theme.fg("dim", t),
			});
			input.focused = false;

			const setToast = (msg: string) => {
				statusToast = msg;
				if (toastTimer) clearTimeout(toastTimer);
				toastTimer = setTimeout(() => {
					statusToast = "";
					invalidate();
					tui.requestRender();
				}, 3000);
				invalidate();
				tui.requestRender();
			};

			const getRows = () => buildActorTreeRows(runtime.store.getAllActors());

			// Pre-select requested path if supplied
			if (initialTargetPath) {
				const idx = getRows().findIndex((r) => r.actor.path === initialTargetPath);
				if (idx >= 0) selectedIndex = idx;
			}

			const getSelectedActor = (): ActorRecord | undefined => {
				const rows = getRows();
				if (rows.length === 0) {
					selectedIndex = 0;
					return undefined;
				}
				if (selectedIndex >= rows.length) selectedIndex = rows.length - 1;
				if (selectedIndex < 0) selectedIndex = 0;
				return rows[selectedIndex]?.actor;
			};

			const syncInputFocus = () => {
				input.focused = outerFocused && focus === "input";
			};

			const loadDiffForSelected = () => {
				const actor = getSelectedActor();
				if (!actor) {
					diffText = "(no actor selected)";
					diffForPath = "";
					return;
				}
				diffForPath = actor.path;
				diffLoading = true;
				invalidate();
				tui.requestRender();
				void runtime.getActorDiff(actor.path).then((result) => {
					if (diffForPath !== actor.path) return;
					diffText = result;
					diffLoading = false;
					scrollOffset = 0;
					followEnd = false;
					invalidate();
					tui.requestRender();
				});
			};

			input.onSubmit = (rawValue: string) => {
				const text = rawValue.trim();
				if (!text) return;
				const actor = getSelectedActor();
				if (!actor) {
					setToast("No actor selected.");
					return;
				}
				input.setValue("");
				followEnd = true;
				void runtime
					.sendMessage(ROOT_PATH, { target: actor.path, message: text, delivery: "steer" }, ctx, {
						fromHuman: true,
					})
					.then((res) => {
						if (res.ok) {
							setToast(`Sent to ${res.target} (${res.action})`);
						} else {
							setToast(`Error: ${res.error}`);
						}
					});
			};

			input.onEscape = () => {
				if (input.getValue().length > 0) {
					input.setValue("");
				} else {
					focus = "list";
					syncInputFocus();
				}
				invalidate();
				tui.requestRender();
			};

			let cachedWidth: number | undefined;
			let cachedHeight: number | undefined;
			let cachedLines: string[] | undefined;

			const invalidate = () => {
				cachedWidth = undefined;
				cachedHeight = undefined;
				cachedLines = undefined;
				input.invalidate();
			};

			const unsub = runtime.onChange(() => {
				invalidate();
				tui.requestRender();
			});

			const buildBodyLines = (innerWidth: number, selected: ActorRecord | undefined): string[] => {
				if (tab === "board") {
					const out: string[] = [];
					const board = runtime.store.getBoardState();
					const entries = Object.values(board.entries).sort((a, b) => a.key.localeCompare(b.key));
					out.push(theme.fg("accent", theme.bold(`Shared Board (v${board.version}, ${entries.length} entries)`)));
					if (entries.length === 0) {
						out.push(theme.fg("dim", "  (empty)"));
					} else {
						for (const e of entries) {
							out.push(theme.fg("accent", `  • ${e.key}`) + theme.fg("dim", ` (by ${e.author}, v${e.version})`));
							for (const wrapped of wrapTextWithAnsi(e.value, Math.max(20, innerWidth - 4))) {
								out.push(`    ${wrapped}`);
							}
						}
					}

					out.push("");
					const events = runtime.getActivity(80);
					out.push(theme.fg("accent", theme.bold(`Recent Activity (${events.length})`)));
					if (events.length === 0) {
						out.push(theme.fg("dim", "  (no activity yet)"));
					} else {
						for (const ev of events) {
							const timeStr = new Date(ev.timestamp).toLocaleTimeString([], {
								hour: "2-digit",
								minute: "2-digit",
								second: "2-digit",
							});
							const route = ev.to ? `${ev.from} → ${ev.to}` : ev.from;
							const line = `${theme.fg("dim", timeStr)} ${theme.fg("muted", `[${ev.kind}]`)} ${theme.fg("accent", route)}: ${ev.summary}`;
							for (const wrapped of wrapTextWithAnsi(line, Math.max(20, innerWidth - 2))) {
								out.push(`  ${wrapped}`);
							}
						}
					}
					return out;
				}

				if (tab === "diff") {
					if (!selected) return [theme.fg("dim", "(no actor selected)")];
					if (diffLoading) return [theme.fg("warning", `Loading workspace diff for ${selected.path}...`)];
					const rawLines = (diffText || "(no diff)").split("\n");
					const out: string[] = [];
					for (const line of rawLines) {
						const styled = line.startsWith("+") && !line.startsWith("+++")
							? theme.fg("success", line)
							: line.startsWith("-") && !line.startsWith("---")
								? theme.fg("error", line)
								: line.startsWith("@@")
									? theme.fg("accent", line)
									: line;
						out.push(...wrapTextWithAnsi(styled, Math.max(20, innerWidth)));
					}
					return out;
				}

				// tab === "actors": transcript of selected actor
				if (!selected) {
					return [theme.fg("dim", "No subagents spawned yet in this session.")];
				}

				const { entries, streamingText } = runtime.getTranscript(selected.path);
				const out: string[] = [];
				const meta = [
					`mode: ${selected.contextMode}`,
					selected.model ? `model: ${selected.model}${selected.thinkingLevel ? `:${selected.thinkingLevel}` : ""}` : "",
					`turns: ${selected.usage.turns}`,
					`cost: ${formatCost(selected.usage.cost)}`,
					`cwd: ${selected.cwd}`,
				]
					.filter(Boolean)
					.join(" · ");
				out.push(theme.fg("dim", meta));
				out.push(theme.fg("dim", "─".repeat(Math.max(10, innerWidth))));

				if (entries.length === 0 && !streamingText) {
					out.push(theme.fg("dim", "(no transcript entries yet)"));
				}

				for (const entry of entries) {
					const prefix =
						entry.role === "user"
							? theme.fg("accent", theme.bold("USER: "))
							: entry.role === "assistant"
								? theme.fg("success", theme.bold("ASST: "))
								: entry.role === "message"
									? theme.fg("warning", theme.bold("MSG:  "))
									: entry.isError
										? theme.fg("error", "ERR:  ")
										: theme.fg("muted", "TOOL: ");

					const wrapped = wrapTextWithAnsi(entry.text, Math.max(20, innerWidth - 6));
					wrapped.forEach((line, idx) => {
						out.push(idx === 0 ? `${prefix}${line}` : `      ${line}`);
					});
				}

				if (streamingText) {
					const wrapped = wrapTextWithAnsi(streamingText, Math.max(20, innerWidth - 6));
					wrapped.forEach((line, idx) => {
						out.push(idx === 0 ? `${theme.fg("warning", "LIVE: ")}${line}` : `      ${line}`);
					});
				}

				return out;
			};

			const scrollBodyBy = (delta: number) => {
				if (delta === 0) return;
				if (followEnd) {
					scrollOffset = lastMaxScroll;
				}
				const next = Math.max(0, Math.min(lastMaxScroll, scrollOffset + delta));
				scrollOffset = next;
				followEnd = next >= lastMaxScroll;
				invalidate();
				tui.requestRender();
			};

			const scrollToTop = () => {
				followEnd = false;
				scrollOffset = 0;
				invalidate();
				tui.requestRender();
			};

			const scrollToBottom = () => {
				followEnd = true;
				scrollOffset = lastMaxScroll;
				invalidate();
				tui.requestRender();
			};

			const component: Component & Focusable & { dispose(): void } = {
				capturesViewportInput: true,
				get focused(): boolean {
					return outerFocused;
				},
				set focused(value: boolean) {
					outerFocused = value;
					syncInputFocus();
				},

				render(width: number): string[] {
					const rowsCount = Math.max(18, Math.min(36, Math.floor(((tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 34) * 0.82)));
					if (cachedLines && cachedWidth === width && cachedHeight === rowsCount) {
						return cachedLines;
					}

					const innerWidth = Math.max(20, width - 4);
					const border = (s: string) => theme.fg("dim", s);
					const frame = (content: string) => `${border("│")} ${padLine(content, innerWidth)} ${border("│")}`;
					const divider = `${border("├")}${border("─".repeat(innerWidth + 2))}${border("┤")}`;
					const labeledDivider = (label: string) => {
						const clean = ` ${label} `;
						const lw = visibleWidth(clean);
						if (lw >= innerWidth) return divider;
						const leftLen = Math.max(1, innerWidth + 2 - lw - 2);
						return `${border("├")}${border("─".repeat(leftLen))}${theme.fg("dim", clean)}${border("──")}${border("┤")}`;
					};
					const topBorder = `${border("╭")}${border("─".repeat(innerWidth + 2))}${border("╮")}`;
					const bottomBorder = `${border("╰")}${border("─".repeat(innerWidth + 2))}${border("╯")}`;

					const rows = getRows();
					const selected = getSelectedActor();
					const counts = runtime.getCounts();

					// Header
					const tabLabel = (id: InspectorTab, label: string) =>
						tab === id ? theme.fg("accent", theme.bold(`[${label}]`)) : theme.fg("muted", ` ${label} `);
					const headerLine =
						theme.fg("accent", theme.bold("Subagents")) +
						theme.fg("dim", ` (${counts.runningCount} run · ${counts.idleCount} idle · ${counts.liveSlotsUsed}/${runtime.config.maxLiveSlots} slots)  `) +
						tabLabel("actors", "Actors") +
						" " +
						tabLabel("board", "Board") +
						(selected?.workspace ? ` ${tabLabel("diff", "Diff")}` : "");

					// Tree section (compact, up to 6 rows when on actors tab)
					const listLines: string[] = [];
					listTopY = -1;
					listBottomY = -1;
					if (tab === "actors") {
						const maxListRows = Math.min(Math.max(rows.length, 1), 6);
						if (rows.length === 0) {
							listLines.push(theme.fg("dim", "  (no subagents in this session)"));
						} else {
							listStartIdx = Math.max(0, Math.min(selectedIndex - Math.floor(maxListRows / 2), rows.length - maxListRows));
							for (let i = listStartIdx; i < Math.min(rows.length, listStartIdx + maxListRows); i++) {
								listLines.push(formatActorRowText(rows[i], theme, i === selectedIndex));
							}
						}
					}

					// Main scrollable viewport height calculation
					const chromeLines =
						2 + // top + bottom borders
						1 + // header
						1 + // divider below header
						(tab === "actors" ? listLines.length + 1 : 0) + // list + divider
						(tab === "actors" ? 3 : 0) + // divider + input label + input line
						2; // divider + footer hints
					const viewportHeight = Math.max(6, rowsCount - chromeLines);
					lastViewportHeight = viewportHeight;

					const allBody = buildBodyLines(innerWidth, selected);
					const maxScroll = Math.max(0, allBody.length - viewportHeight);
					lastMaxScroll = maxScroll;
					if (followEnd) {
						scrollOffset = maxScroll;
					} else {
						scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));
					}
					const visibleBody = allBody.slice(scrollOffset, scrollOffset + viewportHeight);
					while (visibleBody.length < viewportHeight) {
						visibleBody.push("");
					}

					const scrollBadge =
						maxScroll > 0
							? `${scrollOffset + 1}–${Math.min(allBody.length, scrollOffset + viewportHeight)} / ${allBody.length}${followEnd ? " (end)" : ""}`
							: "";

					const output: string[] = [topBorder, frame(headerLine), tab === "actors" ? divider : scrollBadge ? labeledDivider(scrollBadge) : divider];
					if (tab === "actors") {
						listTopY = output.length;
						for (const line of listLines) output.push(frame(line));
						listBottomY = output.length - 1;
						output.push(scrollBadge ? labeledDivider(scrollBadge) : divider);
					}
					for (const line of visibleBody) {
						output.push(frame(line));
					}

					inputTopY = -1;
					if (tab === "actors") {
						output.push(divider);
						inputTopY = output.length;
						const targetHint = selected
							? `${focus === "input" ? theme.fg("accent", theme.bold("● TYPE TO ")) : theme.fg("muted", "○ Message ")}${theme.fg("accent", selected.path)} ${theme.fg("dim", `(${selected.status === "running" ? "will steer" : "will wake"})`)}`
							: theme.fg("dim", "No actor selected");
						output.push(frame(targetHint));
						const inputRendered = input.render(innerWidth);
						output.push(frame(inputRendered[0] ?? ""));
					}

					output.push(divider);
					const footerHints = statusToast
						? theme.fg("warning", statusToast)
						: focus === "input"
							? theme.fg("dim", "Enter send · Ctrl+U/D scroll · Esc back to list · Tab toggle focus")
							: theme.fg(
									"dim",
									`↑/↓ select · u/d or wheel scroll · g/G top/end · i message · b board · v diff · x stop · w widget:${uiState.widgetMode} · Esc close`,
								);
					output.push(frame(footerHints));
					output.push(bottomBorder);

					cachedWidth = width;
					cachedHeight = rowsCount;
					cachedLines = output;
					return output;
				},

				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.type === "wheel") {
						const delta = event.wheelDelta ?? 0;
						if (delta !== 0) {
							scrollBodyBy(delta);
						}
						return { handled: true, render: true };
					}

					if (event.type === "press" && event.button === "left") {
						// Click an actor row in the list
						if (tab === "actors" && listTopY >= 0 && event.y >= listTopY && event.y <= listBottomY) {
							const rows = getRows();
							const clickedIdx = listStartIdx + (event.y - listTopY);
							if (clickedIdx >= 0 && clickedIdx < rows.length) {
								selectedIndex = clickedIdx;
								followEnd = true;
								focus = "list";
								syncInputFocus();
								invalidate();
								return { handled: true, render: true };
							}
						}
						// Click inside the direct-message input area
						if (tab === "actors" && inputTopY >= 0 && event.y >= inputTopY && event.y <= inputTopY + 1) {
							focus = "input";
							syncInputFocus();
							invalidate();
							return { handled: true, render: true };
						}
					}

					return undefined;
				},

				handleInput(data: string): void {
					// Tab toggles focus between list & input (on actors tab)
					if (matchesKey(data, Key.tab) && tab === "actors") {
						focus = focus === "input" ? "list" : "input";
						syncInputFocus();
						invalidate();
						tui.requestRender();
						return;
					}

					// PageUp / PageDown / Ctrl+U / Ctrl+D always scroll the transcript/board/diff viewport
					const halfPage = Math.max(4, Math.floor(lastViewportHeight / 2));
					if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
						scrollBodyBy(-halfPage);
						return;
					}
					if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
						scrollBodyBy(halfPage);
						return;
					}

					// When focused on direct-message input, delegate to pi-tui Input
					if (focus === "input" && tab === "actors") {
						input.handleInput(data);
						invalidate();
						tui.requestRender();
						return;
					}

					// List / navigation mode
					if (matchesKey(data, Key.escape) || data === "q") {
						done();
						return;
					}

					// Single-key scroll shortcuts (MacBook-friendly — no Fn+PageUp needed!)
					if (data === "u") {
						scrollBodyBy(-halfPage);
						return;
					}
					if (data === "d") {
						scrollBodyBy(halfPage);
						return;
					}
					if (data === "[") {
						scrollBodyBy(-3);
						return;
					}
					if (data === "]") {
						scrollBodyBy(3);
						return;
					}
					if (data === "g" || matchesKey(data, Key.home)) {
						scrollToTop();
						return;
					}
					if (data === "G" || matchesKey(data, Key.end)) {
						scrollToBottom();
						return;
					}

					if (matchesKey(data, Key.up) || data === "k") {
						if (tab === "actors") {
							const rows = getRows();
							if (rows.length > 0) {
								selectedIndex = (selectedIndex - 1 + rows.length) % rows.length;
								followEnd = true;
							}
						} else {
							scrollBodyBy(-2);
							return;
						}
						invalidate();
						tui.requestRender();
						return;
					}

					if (matchesKey(data, Key.down) || data === "j") {
						if (tab === "actors") {
							const rows = getRows();
							if (rows.length > 0) {
								selectedIndex = (selectedIndex + 1) % rows.length;
								followEnd = true;
							}
						} else {
							scrollBodyBy(2);
							return;
						}
						invalidate();
						tui.requestRender();
						return;
					}

					if ((matchesKey(data, Key.enter) || data === "i") && tab === "actors") {
						focus = "input";
						syncInputFocus();
						invalidate();
						tui.requestRender();
						return;
					}

					if (data === "b") {
						tab = tab === "board" ? "actors" : "board";
						focus = "list";
						syncInputFocus();
						followEnd = tab === "actors";
						scrollOffset = 0;
						invalidate();
						tui.requestRender();
						return;
					}

					if (data === "v") {
						if (tab === "diff") {
							tab = "actors";
							followEnd = true;
						} else {
							tab = "diff";
							focus = "list";
							syncInputFocus();
							loadDiffForSelected();
						}
						invalidate();
						tui.requestRender();
						return;
					}

					if (data === "r") {
						if (tab === "diff") loadDiffForSelected();
						else {
							invalidate();
							tui.requestRender();
						}
						return;
					}

					if (data === "x" && tab === "actors") {
						const actor = getSelectedActor();
						if (!actor) return;
						void runtime.stopAgent(ROOT_PATH, { target: actor.path, removeWorkspace: false }).then((res) => {
							setToast(res.ok ? `Stopped ${res.stopped.join(", ")}` : `Error: ${res.error}`);
						});
						return;
					}

					if (data === "w") {
						uiState.widgetMode = nextWidgetMode(uiState.widgetMode);
						updateAmbientUI(ctx, runtime, uiState);
						setToast(`Widget mode: ${uiState.widgetMode}`);
						return;
					}
				},

				invalidate,
				dispose() {
					unsub();
					if (toastTimer) clearTimeout(toastTimer);
				},
			};

			return component;
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "92%",
				maxHeight: "88%",
			},
		},
	);
}
