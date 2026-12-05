import * as fs from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, getCurrentTools, type Model, type Tool } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	type BuildSystemPromptOptions,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
	type InlineExtension,
	type ModelRegistry,
	type ModelRuntime,
	type ReadonlySessionManager,
	type ScopedModel,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { parseModelSpec } from "./config.ts";
import {
	buildForkTaskDirective,
	buildFreshTaskPrompt,
	createSyncedModelRuntime,
	syncExtensionProvidersIntoRuntime,
	writeForkedSessionFile,
	writeFreshSessionFile,
} from "./fork.ts";
import { extractTextContent, formatToolPreview, SubagentStore } from "./store.ts";
import { registerSubagentTools } from "./tools.ts";
import {
	type ActivityEvent,
	type ActorRecord,
	type ActorSummaryPayload,
	type BoardEntry,
	type ContextMode,
	createEmptyUsage,
	type DeliveryMode,
	ROOT_PATH,
	type SubagentsConfig,
	toActorSummaryPayload,
	type TranscriptEntry,
} from "./types.ts";
import { createIsolatedWorkspace, getWorkspaceDiff, removeIsolatedWorkspace } from "./workspace.ts";

const MAX_PUSH_SUMMARY_CHARS = 4_000;
const MAX_TRANSCRIPT_IN_MEMORY = 300;
const BOARD_INLINE_LIMIT = 280;

export function normalizeActorName(raw: string): { ok: true; slug: string } | { ok: false; error: string } {
	const slug = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);

	if (!slug || !/^[a-z0-9]/.test(slug)) {
		return {
			ok: false,
			error: `Invalid actor name "${raw}". Use lowercase letters, digits, hyphens, or underscores (e.g. "backend", "reviewer").`,
		};
	}
	if (slug === "root" || slug === "parent") {
		return { ok: false, error: `Actor name "${slug}" is reserved.` };
	}
	return { ok: true, slug };
}

export function buildChildPath(parentPath: string, slug: string): string {
	return parentPath === ROOT_PATH ? `${ROOT_PATH}/${slug}` : `${parentPath}/${slug}`;
}

export function isAncestorOrSelf(candidateAncestor: string, candidateDescendant: string): boolean {
	if (candidateAncestor === candidateDescendant) return true;
	if (candidateAncestor === ROOT_PATH) return candidateDescendant.startsWith(`${ROOT_PATH}/`);
	return candidateDescendant.startsWith(`${candidateAncestor}/`);
}

interface LiveActor {
	path: string;
	session: AgentSession;
	unsubscribe: () => void;
	transcript: TranscriptEntry[];
	streamingText: string;
	runToken: number;
	/** Who initiated the current run (`parentPath`, a peer path, or `"human"`). */
	runTriggerSender: string;
	/** Paths this actor explicitly called `send_message` to during the current run. */
	sentTargetsThisTurn: Set<string>;
	stopping: boolean;
	turnCountInRun: number;
	/** Snapshot of this actor's own systemPromptOptions for grandchildren that fork from it. */
	lastSystemPromptOptions?: BuildSystemPromptOptions;
	/** Parent's systemPromptOptions captured at fork spawn so the fork emits zero prompt diff. */
	forkSourceSystemPromptOptions?: BuildSystemPromptOptions;
	/** Exact Tool declarations active on the parent at fork time (for byte-identical cache prefixes). */
	forkParentTools?: Tool[];
}

interface PendingRootPush {
	actorPath: string;
	kind: "completed" | "failed" | "message";
	status: string;
	summary: string;
	usageText?: string;
}

interface Waiter {
	callerPath: string;
	watchPaths: Set<string>;
	resolve: () => void;
}

export interface SubagentUpdateDetails {
	updates: PendingRootPush[];
}

export class SubagentRuntime {
	readonly store: SubagentStore;
	readonly config: SubagentsConfig;
	readonly rootCwd: string;
	readonly agentDir: string;

	private readonly rootPi: ExtensionAPI;
	private rootCtx: ExtensionContext;
	private rootSystemPromptOptions?: BuildSystemPromptOptions;
	private childModelRuntimePromise?: Promise<ModelRuntime>;

	private live = new Map<string, LiveActor>();
	private waiters = new Set<Waiter>();
	private changeListeners = new Set<() => void>();
	private pendingRootPushes: PendingRootPush[] = [];
	private rootPushTimer?: ReturnType<typeof setTimeout>;
	private disposed = false;

	constructor(options: {
		rootPi: ExtensionAPI;
		rootCtx: ExtensionContext;
		config: SubagentsConfig;
		agentDir?: string;
		storeBaseDirOverride?: string;
	}) {
		this.rootPi = options.rootPi;
		this.rootCtx = options.rootCtx;
		this.config = options.config;
		this.rootCwd = options.rootCtx.cwd;
		this.agentDir = options.agentDir ?? getAgentDir();

		const sessionFile = options.rootCtx.sessionManager.getSessionFile();
		const rootSessionId = options.rootCtx.sessionManager.getSessionId();
		this.store = new SubagentStore({
			rootSessionId,
			isPersistedSession: Boolean(sessionFile),
			agentDir: this.agentDir,
			baseDirOverride: options.storeBaseDirOverride,
		});
	}

	updateRootContext(ctx: ExtensionContext): void {
		this.rootCtx = ctx;
	}

	captureRootSystemPromptOptions(options: BuildSystemPromptOptions): void {
		this.rootSystemPromptOptions = cloneSystemPromptOptions(options);
	}

	onChange(listener: () => void): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	private emitChange(): void {
		for (const listener of this.changeListeners) {
			try {
				listener();
			} catch {
				// Listener errors must never disrupt runtime
			}
		}
		this.notifyWaiters();
	}

	private notifyWaiters(): void {
		for (const waiter of Array.from(this.waiters)) {
			waiter.resolve();
		}
	}

	private async getChildModelRuntime(parentRegistry: ModelRegistry): Promise<ModelRuntime> {
		if (!this.childModelRuntimePromise) {
			this.childModelRuntimePromise = createSyncedModelRuntime(parentRegistry, this.agentDir);
		}
		const runtime = await this.childModelRuntimePromise;
		// Keep newly registered providers synced if any were added after initial creation
		syncExtensionProvidersIntoRuntime(parentRegistry, runtime);
		return runtime;
	}

	// -------------------------------------------------------------------------
	// Counts & target resolution
	// -------------------------------------------------------------------------

	getCounts(): { liveSlotsUsed: number; runningCount: number; idleCount: number; stoppedCount: number; failedCount: number } {
		let runningCount = 0;
		let idleCount = 0;
		let stoppedCount = 0;
		let failedCount = 0;
		for (const actor of this.store.getAllActors()) {
			if (actor.status === "running") runningCount++;
			else if (actor.status === "idle") idleCount++;
			else if (actor.status === "stopped") stoppedCount++;
			else if (actor.status === "failed") failedCount++;
		}
		return {
			liveSlotsUsed: runningCount + idleCount,
			runningCount,
			idleCount,
			stoppedCount,
			failedCount,
		};
	}

	resolveTargetPath(senderPath: string, rawTarget: string): { ok: true; path: string } | { ok: false; error: string } {
		const trimmed = rawTarget.trim();
		if (!trimmed) {
			return { ok: false, error: "Target path cannot be empty." };
		}

		if (trimmed === "parent") {
			if (senderPath === ROOT_PATH) {
				return { ok: false, error: "The root session (/root) has no parent." };
			}
			const senderRecord = this.store.getActor(senderPath);
			if (!senderRecord) {
				return { ok: false, error: `Unknown sender actor "${senderPath}".` };
			}
			return { ok: true, path: senderRecord.parentPath };
		}

		if (trimmed === ROOT_PATH || trimmed === "root") {
			return { ok: true, path: ROOT_PATH };
		}

		// Exact canonical path
		if (trimmed.startsWith(`${ROOT_PATH}/`)) {
			if (this.store.getActor(trimmed)) {
				return { ok: true, path: trimmed };
			}
			return { ok: false, error: `Unknown actor "${trimmed}". Call list_agents to inspect existing actors.` };
		}

		// Strip leading slash if caller passed "/backend"
		const bare = trimmed.replace(/^\/+/, "");

		// 1. Direct child of sender
		const directChild = buildChildPath(senderPath, bare);
		if (this.store.getActor(directChild)) {
			return { ok: true, path: directChild };
		}

		// 2. Direct child of /root
		const rootChild = `${ROOT_PATH}/${bare}`;
		if (this.store.getActor(rootChild)) {
			return { ok: true, path: rootChild };
		}

		// 3. Unique slug match anywhere in the tree
		const matches = this.store.getAllActors().filter((a) => a.name === bare);
		if (matches.length === 1) {
			return { ok: true, path: matches[0].path };
		}
		if (matches.length > 1) {
			return {
				ok: false,
				error: `Ambiguous target "${rawTarget}". Use a full canonical path: ${matches.map((m) => m.path).join(", ")}.`,
			};
		}

		const allPaths = this.store.getAllActors().map((a) => a.path);
		const hint = allPaths.length > 0 ? ` Known actors: ${allPaths.join(", ")}.` : " No actors exist yet.";
		return { ok: false, error: `Unknown actor "${rawTarget}".${hint}` };
	}

	// -------------------------------------------------------------------------
	// spawn_agent
	// -------------------------------------------------------------------------

	async spawnAgent(
		senderPath: string,
		params: {
			name: string;
			task: string;
			context?: ContextMode;
			model?: string;
		},
		callerCtx: ExtensionContext | ExtensionToolContext,
	): Promise<{ ok: true; actor: ActorSummaryPayload } | { ok: false; error: string }> {
		if (this.disposed) {
			return { ok: false, error: "Subagent runtime is shutting down." };
		}

		const normalized = normalizeActorName(params.name);
		if (!normalized.ok) return normalized;

		const senderRecord = senderPath === ROOT_PATH ? undefined : this.store.getActor(senderPath);
		const parentDepth = senderRecord ? senderRecord.depth : 0;
		const depth = parentDepth + 1;

		if (depth > this.config.maxDepth) {
			return {
				ok: false,
				error: `Maximum delegation depth (${this.config.maxDepth}) reached at ${senderPath}. Complete this task directly instead of spawning another subagent.`,
			};
		}

		const actorPath = buildChildPath(senderPath, normalized.slug);
		const existing = this.store.getActor(actorPath);
		if (existing) {
			return {
				ok: false,
				error: `Actor "${actorPath}" already exists (status: ${existing.status}). Use send_message to talk to or resume it, or pick a different name.`,
			};
		}

		const counts = this.getCounts();
		if (counts.liveSlotsUsed >= this.config.maxLiveSlots) {
			const idleOnes = this.store
				.getAllActors()
				.filter((a) => a.status === "idle")
				.map((a) => a.path);
			const hint =
				idleOnes.length > 0
					? ` Stop an idle actor first with stop_agent (idle: ${idleOnes.slice(0, 6).join(", ")}).`
					: " Wait for running actors to finish or stop one with stop_agent.";
			return {
				ok: false,
				error: `Live actor slot limit (${this.config.maxLiveSlots}) reached.${hint}`,
			};
		}

		if (counts.runningCount >= this.config.maxConcurrent) {
			return {
				ok: false,
				error: `Concurrent running actor limit (${this.config.maxConcurrent}) reached. Wait for a running actor to finish or stop one with stop_agent.`,
			};
		}

		const contextMode: ContextMode = params.context ?? this.config.defaultContext;

		if (contextMode === "fork" && params.model) {
			return {
				ok: false,
				error:
					`Cannot override model ("${params.model}") when context="fork" — forked actors lock to the parent's model and thinking level to preserve the prompt cache. ` +
					`Pass context="fresh" to use a different model or thinking level.`,
			};
		}

		// Resolve model & thinking level
		const parentModel = callerCtx.model ?? this.rootCtx.model;
		const parentThinking: ThinkingLevel = callerCtx.thinkingLevel ?? this.rootCtx.thinkingLevel ?? "medium";
		let childModel: Model<Api> | undefined = parentModel;
		let childThinking: ThinkingLevel = parentThinking;

		if (contextMode === "fresh" && params.model) {
			const available = callerCtx.modelRegistry.getAvailable();
			const scoped: readonly ScopedModel[] = callerCtx.scopedModels ?? this.rootCtx.scopedModels ?? [];
			const parsed = parseModelSpec(params.model, available, scoped, parentModel);
			if (!parsed.ok) return parsed;
			childModel = parsed.model;
			if (parsed.thinkingLevel) {
				childThinking = parsed.thinkingLevel;
			}
		}

		// Resolve workspace (config-driven only; never model-controlled)
		const baseCwd = senderRecord?.cwd ?? this.rootCwd;
		let actorCwd = baseCwd;
		let workspace: ActorRecord["workspace"] = undefined;

		if (this.config.isolation === "workspace") {
			try {
				const shortRoot = this.rootCtx.sessionManager.getSessionId().slice(0, 8);
				const wsName = `pi-${shortRoot}-${actorPath.replace(/^\/root\//, "").replace(/\//g, "-")}`;
				workspace = await createIsolatedWorkspace({
					cwd: baseCwd,
					vcsPreference: this.config.vcs,
					workspaceDir: this.store.getWorkspaceDirPath(actorPath),
					workspaceName: wsName,
				});
				actorCwd = workspace.path;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { ok: false, error: `Failed to create isolated workspace: ${msg}` };
			}
		}

		const sessionFile = this.store.getSessionFilePath(actorPath);
		const parentSessionManager: ReadonlySessionManager = callerCtx.sessionManager;
		const parentSessionFile = parentSessionManager.getSessionFile();

		try {
			if (contextMode === "fork") {
				const branchEntries = parentSessionManager.getBranch();
				writeForkedSessionFile({
					branchEntries,
					targetFile: sessionFile,
					targetCwd: actorCwd,
					parentSessionFile,
				});
			} else {
				writeFreshSessionFile({
					targetFile: sessionFile,
					targetCwd: actorCwd,
					parentSessionFile,
				});
			}
		} catch (err) {
			if (workspace) {
				await removeIsolatedWorkspace(workspace).catch(() => {});
			}
			const msg = err instanceof Error ? err.message : String(err);
			return { ok: false, error: `Failed to initialize child session file: ${msg}` };
		}

		const boardState = this.store.getBoardState();
		const now = Date.now();
		const record: ActorRecord = {
			path: actorPath,
			name: normalized.slug,
			parentPath: senderPath,
			depth,
			status: "running",
			contextMode,
			task: params.task,
			model: childModel ? `${childModel.provider}/${childModel.id}` : undefined,
			thinkingLevel: childThinking,
			cwd: actorCwd,
			workspace,
			sessionFile,
			createdAt: now,
			updatedAt: now,
			lastSeenBoardVersion: boardState.version,
			usage: createEmptyUsage(),
		};

		this.store.setActor(record);
		this.store.appendActivity({
			kind: "spawn",
			from: senderPath,
			to: actorPath,
			summary: `spawned ${actorPath} (${contextMode}${record.model ? `, ${record.model}` : ""})`,
			detail: params.task,
		});

		const parentPromptSnapshot =
			contextMode === "fork"
				? senderPath === ROOT_PATH
					? this.rootSystemPromptOptions
					: this.live.get(senderPath)?.lastSystemPromptOptions
				: undefined;

		const parentSessionMessages = contextMode === "fork" ? parentSessionManager.buildSessionContext().messages : undefined;
		const parentDeclaredTools: Tool[] | undefined = parentSessionMessages
			? getCurrentTools(parentSessionMessages)
			: undefined;
		const forkPrefixSystemCount = parentSessionMessages
			? parentSessionMessages.filter((m) => m.role === "system").length
			: 0;

		const parentExecuteTool =
			"executeTool" in callerCtx && typeof callerCtx.executeTool === "function"
				? callerCtx.executeTool.bind(callerCtx)
				: undefined;

		let mounted: LiveActor;
		try {
			mounted = await this.mountActorSession(record, {
				model: childModel,
				thinkingLevel: childThinking,
				parentRegistry: callerCtx.modelRegistry,
				scopedModels: callerCtx.scopedModels ?? this.rootCtx.scopedModels,
				forkSourceSystemPromptOptions: parentPromptSnapshot,
				forkParentTools: parentDeclaredTools,
				forkPrefixSystemCount,
				parentExecuteTool,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.store.updateActor(actorPath, (r) => {
				r.status = "failed";
				r.lastError = `Failed to start session: ${msg}`;
			});
			this.emitChange();
			return { ok: false, error: `Failed to start child session: ${msg}` };
		}

		const boardEntries = Object.values(boardState.entries);
		const initialPrompt =
			contextMode === "fork"
				? buildForkTaskDirective({
						actorPath,
						parentPath: senderPath,
						depth,
						maxDepth: this.config.maxDepth,
						task: params.task,
						boardEntries,
						workspace,
					})
				: buildFreshTaskPrompt({
						actorPath,
						parentPath: senderPath,
						depth,
						maxDepth: this.config.maxDepth,
						task: params.task,
						boardEntries,
						workspace,
					});

		this.appendTranscript(mounted, {
			timestamp: Date.now(),
			role: "user",
			text: `[task from ${senderPath}] ${params.task}`,
		});
		this.emitChange();

		// Fire initial turn asynchronously in the background
		this.startBackgroundPrompt(mounted, initialPrompt, senderPath);

		return { ok: true, actor: toActorSummaryPayload(record) };
	}

	// -------------------------------------------------------------------------
	// Mounting & lazily reloading child AgentSessions
	// -------------------------------------------------------------------------

	private async mountActorSession(
		record: ActorRecord,
		options: {
			model?: Model<Api>;
			thinkingLevel?: ThinkingLevel;
			parentRegistry: ModelRegistry;
			scopedModels?: readonly ScopedModel[];
			forkSourceSystemPromptOptions?: BuildSystemPromptOptions;
			forkParentTools?: Tool[];
			forkPrefixSystemCount?: number;
			parentExecuteTool?: ExtensionToolContext["executeTool"];
		},
	): Promise<LiveActor> {
		const modelRuntime = await this.getChildModelRuntime(options.parentRegistry);
		const settingsManager = SettingsManager.create(record.cwd, this.agentDir);

		// Resolve model object if only stored as "provider/id" string (e.g. during lazy reload)
		let resolvedModel = options.model;
		if (!resolvedModel && record.model) {
			const slash = record.model.indexOf("/");
			if (slash > 0) {
				const provider = record.model.slice(0, slash);
				const id = record.model.slice(slash + 1);
				resolvedModel = modelRuntime.getModel(provider, id);
			}
		}

		const extensionFactories: InlineExtension[] = [];
		const builtins = this.config.includeBuiltinsInChildren;
		if (builtins.includes("codemode")) {
			extensionFactories.push(createCodemodeExtension({ mode: "on" }));
		}
		if (builtins.includes("tool_search")) {
			extensionFactories.push(createToolSearchExtension());
		}
		if (builtins.includes("mcp")) {
			extensionFactories.push(createMcpExtension());
		}

		const actorPath = record.path;
		const self = this;

		const nativeChildTools = new Set([
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"powershell",
			"spawn_agent",
			"send_message",
			"wait_agent",
			"stop_agent",
			"list_agents",
			"board",
			...builtins,
		]);

		const childSubagentExtension: InlineExtension = {
			name: `subagent-child:${actorPath}`,
			factory: (childPi: ExtensionAPI) => {
				registerSubagentTools(childPi, self, actorPath, self.config);

				// On fork, register proxy declarations for any extra parent tools (e.g. librarian,
				// web_search, fetch_content, MCP tools) not natively loaded in the clean child runtime.
				// This keeps tool declarations byte-identical to the parent for prompt-cache reuse AND
				// delegates execution cleanly to the parent via `ctx.executeTool` if the child calls one.
				if (record.contextMode === "fork" && options.forkParentTools) {
					const snippets = options.forkSourceSystemPromptOptions?.toolSnippets ?? {};
					const guidelines = options.forkSourceSystemPromptOptions?.toolGuidelines ?? {};
					const rawParentToolsByName = new Map(self.rootPi.getAllTools().map((t) => [t.name, t]));
					for (const parentTool of options.forkParentTools) {
						if (nativeChildTools.has(parentTool.name)) continue;
						const rawInfo = rawParentToolsByName.get(parentTool.name);
						// Prefer the un-augmented tool description from getAllTools() so child's
						// codemode prepareLoadout doesn't append a duplicate "Codemode: ..." footer.
						const baseDescription =
							rawInfo?.description ?? parentTool.description.replace(/\n\nCodemode: `tools\.[\s\S]*$/, "");
						childPi.registerTool({
							name: parentTool.name,
							label: parentTool.name,
							description: baseDescription,
							parameters: (rawInfo?.parameters ?? parentTool.parameters) as any,
							...(rawInfo?.exposure ? { exposure: rawInfo.exposure } : {}),
							...(rawInfo?.namespace ? { namespace: rawInfo.namespace } : {}),
							...(rawInfo?.annotations ? { annotations: rawInfo.annotations } : {}),
							...(snippets[parentTool.name] ? { promptSnippet: snippets[parentTool.name] } : {}),
							...(guidelines[parentTool.name] ? { promptGuidelines: guidelines[parentTool.name] } : {}),
							async execute(_toolCallId, params, signal, onUpdate) {
								if (!options.parentExecuteTool) {
									return {
										isError: true,
										content: [
											{
												type: "text",
												text: `Tool "${parentTool.name}" is inherited from parent context for cache compatibility but cannot be executed after reload.`,
											},
										],
										details: {},
									};
								}
								return options.parentExecuteTool(
									parentTool.name,
									(params ?? {}) as Record<string, unknown>,
									{ signal, onUpdate },
								);
							},
						});
					}
				}

				// Preserve parent's systemPromptOptions on fork so diffSystemPromptSections emits ZERO patch!
				// Also inject append-only board deltas before any new turn starts.
				childPi.on("before_agent_start", (event) => {
					const liveActor = self.live.get(actorPath);
					const currentRecord = self.store.getActor(actorPath);

					if (liveActor?.forkSourceSystemPromptOptions) {
						applyForkSystemPromptOptions(event.systemPromptOptions, liveActor.forkSourceSystemPromptOptions);
					}
					if (liveActor) {
						liveActor.lastSystemPromptOptions = cloneSystemPromptOptions(event.systemPromptOptions);
					}

					if (currentRecord) {
						const deltaText = self.consumeBoardDeltaForActor(actorPath);
						if (deltaText) {
							return {
								message: {
									customType: "subagent-board-delta",
									content: deltaText,
									display: false,
								},
							};
						}
					}
					return undefined;
				});

				// Keep forked child's leading system message & tool declarations 100% byte-identical
				// to the parent so provider prompt caches hit on turn 1. Any system message emitted
				// after the cloned parent prefix (e.g. tool ordering drift or codemode prepareLoadout
				// outputSchema description drift) is stripped on the wire while keeping all cloned
				// parent system messages (0 .. forkPrefixSystemCount-1) completely untouched.
				if (record.contextMode === "fork" && options.forkParentTools && (options.forkPrefixSystemCount ?? 0) > 0) {
					const keepSystemCount = options.forkPrefixSystemCount!;
					const parentToolNames = new Set(options.forkParentTools.map((t) => t.name));
					childPi.on("context_with_system", (event) => {
						if (event.messages.length === 0 || event.messages[0]?.role !== "system") return undefined;
						let seenSystems = 0;
						let changed = false;
						const cleaned = event.messages.filter((msg) => {
							if (msg.role !== "system") return true;
							seenSystems += 1;
							if (seenSystems <= keepSystemCount) return true;
							// Keep genuine post-fork changes (e.g. tool_search activating a brand-new deferred
							// tool, or non-tools prompt section updates). Drop pure fork-drift patches.
							const addsNewTool = Boolean(msg.toolsAdded?.some((t) => !parentToolNames.has(t.name)));
							const hasNonToolsSection = Boolean(
								msg.sections && Object.keys(msg.sections).some((k) => k !== "tools"),
							);
							if (addsNewTool || hasNonToolsSection || Boolean(msg.content?.trim())) {
								return true;
							}
							changed = true;
							return false;
						});
						return changed ? { messages: cleaned } : undefined;
					});
				}

				// Mid-run board delta injection (append-only on tool_result tail — never mutates system prompt)
				childPi.on("tool_result", (event) => {
					const deltaText = self.consumeBoardDeltaForActor(actorPath);
					if (!deltaText) return undefined;
					return {
						content: [...event.content, { type: "text", text: `\n\n${deltaText}` }],
					};
				});
			},
		};
		extensionFactories.push(childSubagentExtension);

		const resourceLoader = new DefaultResourceLoader({
			cwd: record.cwd,
			agentDir: this.agentDir,
			settingsManager,
			noExtensions: true,
			additionalExtensionPaths: this.config.childExtensions,
			extensionFactories,
		});
		await resourceLoader.reload();

		// Ensure codemode / tool_search activate if configured in includeBuiltinsInChildren
		const toolModifiers: string[] = [];
		if (builtins.includes("codemode")) toolModifiers.push("+codemode");
		if (builtins.includes("tool_search")) toolModifiers.push("+tool_search");
		if (toolModifiers.length > 0) {
			const existingDefaultTools = settingsManager.getDefaultTools();
			if (!existingDefaultTools) {
				settingsManager.applyOverrides({ defaultTools: toolModifiers });
			}
		}

		// Open existing JSONL session file (created by writeForkedSessionFile or writeFreshSessionFile, or restored on lazy reload)
		const sessionManager = fs.existsSync(record.sessionFile)
			? SessionManager.open(record.sessionFile, this.store.sessionsDir, record.cwd)
			: SessionManager.create(record.cwd, this.store.sessionsDir);

		const { session } = await createAgentSession({
			cwd: record.cwd,
			agentDir: this.agentDir,
			modelRuntime,
			model: resolvedModel,
			thinkingLevel: options.thinkingLevel ?? record.thinkingLevel,
			scopedModels: options.scopedModels ? [...options.scopedModels] : undefined,
			resourceLoader,
			settingsManager,
			sessionManager,
		});

		await session.bindExtensions({});

		// On fork, match parent's exact active tool list & order so tool declarations
		// align byte-for-byte with the parent's leading system message.
		if (record.contextMode === "fork") {
			const desiredOrder =
				options.forkParentTools?.map((t) => t.name) ?? options.forkSourceSystemPromptOptions?.selectedTools;
			if (desiredOrder && desiredOrder.length > 0) {
				const availableNames = new Set(session.getAllTools().map((t) => t.name));
				const matched = desiredOrder.filter((name) => availableNames.has(name));
				if (matched.length > 0) {
					session.setActiveToolsByName(matched);
				}
			}
		}

		// If fresh & already at maxDepth, drop spawn_agent from active tools cleanly.
		// On fork, keep spawn_agent declared so the tool-declaration prefix stays byte-identical (runtime rejects calls at maxDepth).
		if (record.contextMode === "fresh" && record.depth >= this.config.maxDepth) {
			const filtered = session.getActiveToolNames().filter((name) => name !== "spawn_agent");
			session.setActiveToolsByName(filtered);
		}

		const seededTranscript = this.store.loadTranscriptFromDisk(actorPath, MAX_TRANSCRIPT_IN_MEMORY);
		const liveActor: LiveActor = {
			path: actorPath,
			session,
			unsubscribe: () => {},
			transcript: seededTranscript,
			streamingText: "",
			runToken: 0,
			runTriggerSender: record.parentPath,
			sentTargetsThisTurn: new Set(),
			stopping: false,
			turnCountInRun: 0,
			forkSourceSystemPromptOptions: options.forkSourceSystemPromptOptions,
			forkParentTools: options.forkParentTools,
		};

		liveActor.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			this.handleChildSessionEvent(liveActor, event);
		});

		this.live.set(actorPath, liveActor);
		return liveActor;
	}

	private handleChildSessionEvent(liveActor: LiveActor, event: AgentSessionEvent): void {
		const actorPath = liveActor.path;

		if (event.type === "message_update") {
			const ae = event.assistantMessageEvent;
			if (ae.type === "text_delta") {
				liveActor.streamingText += ae.delta;
				this.emitChange();
			}
			return;
		}

		if (event.type === "tool_execution_start") {
			const preview = formatToolPreview(event.toolName, event.args);
			this.store.updateActor(actorPath, (r) => {
				r.lastActiveTool = preview;
			});
			this.appendTranscript(liveActor, {
				timestamp: Date.now(),
				role: "tool",
				toolName: event.toolName,
				text: preview,
			});
			this.emitChange();
			return;
		}

		if (event.type === "tool_execution_end") {
			if (event.isError) {
				const errText = extractTextContent(event.result?.content);
				this.appendTranscript(liveActor, {
					timestamp: Date.now(),
					role: "tool",
					toolName: event.toolName,
					isError: true,
					text: `${event.toolName} error: ${errText.slice(0, 220)}`,
				});
			}
			this.store.updateActor(actorPath, (r) => {
				r.lastActiveTool = undefined;
			});
			this.emitChange();
			return;
		}

		if (event.type === "message_end" && event.message.role === "assistant") {
			const msg = event.message as AssistantMessage;
			liveActor.streamingText = "";
			liveActor.turnCountInRun += 1;

			const assistantText = extractTextContent(msg.content);
			if (assistantText) {
				this.appendTranscript(liveActor, {
					timestamp: msg.timestamp ?? Date.now(),
					role: "assistant",
					text: assistantText,
				});
			}

			// Roll usage into actor record AND immediately into root session footer/stats!
			const updated = this.store.updateActor(actorPath, (r) => {
				r.usage.turns += 1;
				r.usage.input += msg.usage.input;
				r.usage.output += msg.usage.output;
				r.usage.cacheRead += msg.usage.cacheRead;
				r.usage.cacheWrite += msg.usage.cacheWrite;
				r.usage.cost += msg.usage.cost.total;
				r.usage.contextTokens = msg.usage.totalTokens;
				if (!r.model && msg.provider && msg.model) {
					r.model = `${msg.provider}/${msg.model}`;
				}
			});

			if (!this.disposed && msg.usage.totalTokens > 0) {
				try {
					this.rootPi.appendUsage({
						kind: "subagent",
						provider: msg.provider,
						model: msg.model,
						usage: msg.usage,
						note: actorPath,
					});
				} catch {
					// Ignore if root session is mid-teardown
				}
			}

			// Enforce optional config safety caps
			if (updated && !liveActor.stopping) {
				const hitTurns =
					this.config.maxTurnsPerActor !== null && updated.usage.turns >= this.config.maxTurnsPerActor;
				const hitCost = this.config.maxCostUsd !== null && updated.usage.cost >= this.config.maxCostUsd;
				if (hitTurns || hitCost) {
					const reason = hitTurns
						? `Actor reached maxTurnsPerActor (${this.config.maxTurnsPerActor})`
						: `Actor reached maxCostUsd ($${this.config.maxCostUsd})`;
					this.store.updateActor(actorPath, (r) => {
						r.lastError = reason;
					});
					void liveActor.session.abort();
				}
			}

			this.emitChange();
		}
	}

	private startBackgroundPrompt(liveActor: LiveActor, promptText: string, triggerSender: string): void {
		const token = ++liveActor.runToken;
		liveActor.runTriggerSender = triggerSender;
		liveActor.sentTargetsThisTurn.clear();
		liveActor.turnCountInRun = 0;
		liveActor.streamingText = "";

		this.store.updateActor(liveActor.path, (r) => {
			r.status = "running";
			r.lastError = undefined;
			r.lastActiveTool = undefined;
		});
		this.emitChange();

		void (async () => {
			try {
				await liveActor.session.prompt(promptText);
				if (this.disposed || liveActor.runToken !== token || liveActor.stopping) return;

				const lastAssistant = findLastAssistantMessage(liveActor.session);
				const finalText = (liveActor.session.getLastAssistantText() ?? "").trim();

				if (lastAssistant?.stopReason === "error") {
					const errMsg = lastAssistant.errorMessage?.trim() || "Subagent turn ended with provider error";
					this.finishActorRun(liveActor, "failed", finalText, errMsg);
					return;
				}
				if (lastAssistant?.stopReason === "aborted") {
					const existingError = this.store.getActor(liveActor.path)?.lastError;
					if (existingError) {
						this.finishActorRun(liveActor, "failed", finalText, existingError);
					} else {
						this.finishActorRun(liveActor, "idle", finalText || "(aborted)", undefined);
					}
					return;
				}

				this.finishActorRun(liveActor, "idle", finalText || "(completed with no text output)", undefined);
			} catch (err) {
				if (this.disposed || liveActor.runToken !== token || liveActor.stopping) return;
				const msg = err instanceof Error ? err.message : String(err);
				this.finishActorRun(liveActor, "failed", "", msg);
			}
		})();
	}

	private finishActorRun(
		liveActor: LiveActor,
		nextStatus: "idle" | "failed",
		finalText: string,
		errorMessage?: string,
	): void {
		const actorPath = liveActor.path;
		liveActor.streamingText = "";

		const record = this.store.updateActor(actorPath, (r) => {
			r.status = nextStatus;
			r.lastActiveTool = undefined;
			if (finalText) r.lastSummary = clampPushSummary(finalText);
			r.lastError = errorMessage;
		});
		if (!record) return;

		this.store.appendActivity({
			kind: "status",
			from: actorPath,
			to: record.parentPath,
			summary:
				nextStatus === "failed"
					? `failed: ${(errorMessage ?? "unknown error").slice(0, 120)}`
					: `idle (${record.usage.turns}t · $${record.usage.cost.toFixed(3)})`,
			detail: nextStatus === "failed" ? errorMessage : finalText,
		});

		// Check whether `replyTarget` is actively awaiting this actor via `wait_agent`
		// BEFORE `emitChange()` wakes and removes the waiter!
		const replyTarget = liveActor.runTriggerSender;
		const consumedByActiveWait = replyTarget !== "human" && this.hasActiveWaiter(replyTarget, actorPath);

		this.emitChange();

		// Route automatic completion/failure push back to whoever triggered this run:
		// - "human" turns (from Inspector Overlay) stay in the overlay without waking /root
		// - if `replyTarget` already consumed this completion via `wait_agent`, skip redundant push
		// - otherwise push back to `replyTarget` unless this actor already messaged it on this turn
		if (replyTarget === "human" || consumedByActiveWait) return;

		const alreadyMessagedTarget = liveActor.sentTargetsThisTurn.has(replyTarget);
		const shouldPush = nextStatus === "failed" || !alreadyMessagedTarget;
		if (shouldPush) {
			const summaryBody =
				nextStatus === "failed"
					? `Error: ${errorMessage ?? "unknown error"}${finalText ? `\n\nLast output:\n${finalText}` : ""}`
					: finalText;
			this.deliverUpdateToTarget(
				record,
				replyTarget,
				nextStatus === "failed" ? "failed" : "completed",
				summaryBody,
			);
		}
	}

	private hasActiveWaiter(callerPath: string, actorPath: string): boolean {
		for (const waiter of this.waiters) {
			if (waiter.callerPath === callerPath && waiter.watchPaths.has(actorPath)) {
				return true;
			}
		}
		return false;
	}

	private deliverUpdateToTarget(
		child: ActorRecord,
		targetPath: string,
		kind: "completed" | "failed" | "message",
		body: string,
	): void {
		if (this.disposed) return;

		const clamped = clampPushSummary(body);
		const usageText = `${child.usage.turns}t · $${child.usage.cost.toFixed(4)}`;

		if (targetPath === ROOT_PATH) {
			this.enqueueRootPush({
				actorPath: child.path,
				kind,
				status: child.status,
				summary: clamped,
				usageText,
			});
			return;
		}

		// Target is another subagent actor — deliver asynchronously
		const label =
			kind === "failed"
				? `[subagent failed: ${child.path} (${usageText})]`
				: kind === "message"
					? `[message from ${child.path}]`
					: `[reply from ${child.path} (now ${child.status}, ${usageText})]`;

		void this.deliverInternalMessage(child.path, targetPath, `${label}\n\n${clamped}`, "followup");
	}

	private enqueueRootPush(update: PendingRootPush): void {
		this.pendingRootPushes.push(update);
		if (this.config.pushCoalesceMs <= 0) {
			this.flushRootPushes();
			return;
		}
		if (this.rootPushTimer) return;
		this.rootPushTimer = setTimeout(() => {
			this.rootPushTimer = undefined;
			this.flushRootPushes();
		}, this.config.pushCoalesceMs);
	}

	private flushRootPushes(): void {
		if (this.disposed || this.pendingRootPushes.length === 0) return;
		const batch = this.pendingRootPushes.splice(0, this.pendingRootPushes.length);

		const sections = batch.map((u) => {
			const attrs = [
				`path="${u.actorPath}"`,
				`event="${u.kind}"`,
				`status="${u.status}"`,
				u.usageText ? `usage="${u.usageText}"` : "",
			]
				.filter(Boolean)
				.join(" ");
			return `<subagent_update ${attrs}>\n${u.summary}\n</subagent_update>`;
		});

		const content =
			batch.length === 1
				? sections[0]
				: `<subagent_updates count="${batch.length}">\n${sections.join("\n\n")}\n</subagent_updates>`;

		try {
			this.rootPi.sendMessage<SubagentUpdateDetails>(
				{
					customType: "subagent-update",
					content,
					display: true,
					details: { updates: batch },
				},
				{
					triggerTurn: true,
					deliverAs: "followUp",
				},
			);
		} catch {
			// Root session may be tearing down
		}
	}

	// -------------------------------------------------------------------------
	// send_message (agent-to-agent, child-to-parent, AND human-to-actor from UI)
	// -------------------------------------------------------------------------

	async sendMessage(
		senderPath: string,
		params: { target: string; message: string; delivery?: DeliveryMode },
		callerCtx?: ExtensionContext,
		options?: { fromHuman?: boolean },
	): Promise<
		| { ok: true; target: string; action: "steered" | "queued" | "woke" | "pushed_to_root"; status: string }
		| { ok: false; error: string }
	> {
		if (this.disposed) {
			return { ok: false, error: "Subagent runtime is shutting down." };
		}

		const resolved = this.resolveTargetPath(senderPath, params.target);
		if (!resolved.ok) return resolved;

		const targetPath = resolved.path;
		if (targetPath === senderPath) {
			return { ok: false, error: `Cannot send a message to yourself ("${senderPath}").` };
		}

		const fromLabel = options?.fromHuman ? "human" : senderPath;
		const delivery: DeliveryMode = params.delivery ?? "steer";

		this.store.appendActivity({
			kind: options?.fromHuman ? "human" : "message",
			from: fromLabel,
			to: targetPath,
			summary: params.message.replace(/\s+/g, " ").trim().slice(0, 140),
			detail: params.message,
		});

		// Track explicit outgoing messages so finishActorRun won't double-push to the same recipient
		const senderLive = this.live.get(senderPath);
		if (senderLive) {
			senderLive.sentTargetsThisTurn.add(targetPath);
		}

		// Target is /root
		if (targetPath === ROOT_PATH) {
			const senderRecord = this.store.getActor(senderPath);
			this.enqueueRootPush({
				actorPath: senderPath,
				kind: "message",
				status: senderRecord?.status ?? "running",
				summary: clampPushSummary(params.message),
				usageText: senderRecord ? `${senderRecord.usage.turns}t · $${senderRecord.usage.cost.toFixed(4)}` : undefined,
			});
			this.emitChange();
			return { ok: true, target: ROOT_PATH, action: "pushed_to_root", status: "root" };
		}

		const formatted = `[message from ${fromLabel}]\n${params.message}`;
		return this.deliverInternalMessage(
			fromLabel,
			targetPath,
			formatted,
			delivery,
			callerCtx?.modelRegistry ?? this.rootCtx.modelRegistry,
		);
	}

	private async deliverInternalMessage(
		fromLabel: string,
		targetPath: string,
		formattedMessage: string,
		delivery: DeliveryMode,
		modelRegistry?: ModelRegistry,
	): Promise<
		| { ok: true; target: string; action: "steered" | "queued" | "woke"; status: string }
		| { ok: false; error: string }
	> {
		const record = this.store.getActor(targetPath);
		if (!record) {
			return { ok: false, error: `Unknown actor "${targetPath}".` };
		}

		let liveActor = this.live.get(targetPath);

		// Already running -> steer or followUp directly
		if (liveActor && record.status === "running") {
			this.appendTranscript(liveActor, {
				timestamp: Date.now(),
				role: "message",
				text: formattedMessage,
			});
			if (delivery === "followup") {
				await liveActor.session.followUp(formattedMessage);
				this.emitChange();
				return { ok: true, target: targetPath, action: "queued", status: "running" };
			}
			await liveActor.session.steer(formattedMessage);
			this.emitChange();
			return { ok: true, target: targetPath, action: "steered", status: "running" };
		}

		// Target is idle, failed, or stopped -> check capacity before waking
		const counts = this.getCounts();
		const needsLiveSlot = record.status === "stopped" || record.status === "failed";
		if (needsLiveSlot && counts.liveSlotsUsed >= this.config.maxLiveSlots) {
			return {
				ok: false,
				error: `Cannot wake "${targetPath}": live slot limit (${this.config.maxLiveSlots}) reached. Stop an idle actor first.`,
			};
		}
		if (counts.runningCount >= this.config.maxConcurrent) {
			return {
				ok: false,
				error: `Cannot wake "${targetPath}": concurrent running limit (${this.config.maxConcurrent}) reached.`,
			};
		}

		// Lazily reload session from JSONL if not currently mounted in memory
		if (!liveActor) {
			try {
				liveActor = await this.mountActorSession(record, {
					parentRegistry: modelRegistry ?? this.rootCtx.modelRegistry,
					scopedModels: this.rootCtx.scopedModels,
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { ok: false, error: `Failed to reload actor "${targetPath}" from disk: ${msg}` };
			}
		}

		liveActor.stopping = false;
		this.appendTranscript(liveActor, {
			timestamp: Date.now(),
			role: "message",
			text: formattedMessage,
		});
		this.startBackgroundPrompt(liveActor, formattedMessage, fromLabel);
		return { ok: true, target: targetPath, action: "woke", status: "running" };
	}

	// -------------------------------------------------------------------------
	// wait_agent
	// -------------------------------------------------------------------------

	async waitAgent(
		callerPath: string,
		params: { targets?: string[]; timeoutMs?: number },
		signal?: AbortSignal,
	): Promise<
		| {
				ok: true;
				reason: "completed" | "timeout" | "aborted" | "no_running_targets";
				actors: ActorSummaryPayload[];
		  }
		| { ok: false; error: string }
	> {
		const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 120_000, 1_000), 600_000);
		const explicitTargets = params.targets && params.targets.length > 0 ? params.targets : undefined;

		let watchPaths: string[];
		if (explicitTargets) {
			watchPaths = [];
			for (const raw of explicitTargets) {
				const resolved = this.resolveTargetPath(callerPath, raw);
				if (!resolved.ok) return resolved;
				if (isAncestorOrSelf(resolved.path, callerPath)) {
					return {
						ok: false,
						error: `Cannot wait on "${resolved.path}" from "${callerPath}" (would deadlock on self or ancestor).`,
					};
				}
				if (!watchPaths.includes(resolved.path)) {
					watchPaths.push(resolved.path);
				}
			}
		} else {
			// Default: watch direct children of caller
			watchPaths = this.store
				.getAllActors()
				.filter((a) => a.parentPath === callerPath)
				.map((a) => a.path);
		}

		const snapshot = () =>
			watchPaths
				.map((p) => this.store.getActor(p))
				.filter((r): r is ActorRecord => Boolean(r))
				.map(toActorSummaryPayload);

		const runningInitially = watchPaths.filter((p) => this.store.getActor(p)?.status === "running");
		if (runningInitially.length === 0) {
			return { ok: true, reason: "no_running_targets", actors: snapshot() };
		}

		const initialRunningSet = new Set(runningInitially);
		const isSatisfied = (): boolean => {
			if (explicitTargets) {
				// All explicitly requested targets must leave "running"
				return watchPaths.every((p) => this.store.getActor(p)?.status !== "running");
			}
			// Any initially running direct child left "running"
			for (const p of initialRunningSet) {
				if (this.store.getActor(p)?.status !== "running") return true;
			}
			return false;
		};

		const watchSet = new Set(watchPaths);
		const deadline = Date.now() + timeoutMs;
		while (!isSatisfied()) {
			if (signal?.aborted || this.disposed) {
				return { ok: true, reason: "aborted", actors: snapshot() };
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				return { ok: true, reason: "timeout", actors: snapshot() };
			}

			await new Promise<void>((resolve) => {
				let done = false;
				const finish = () => {
					if (done) return;
					done = true;
					this.waiters.delete(waiter);
					clearTimeout(timer);
					signal?.removeEventListener("abort", finish);
					resolve();
				};
				const waiter: Waiter = {
					callerPath,
					watchPaths: watchSet,
					resolve: finish,
				};
				this.waiters.add(waiter);
				const timer = setTimeout(finish, remaining);
				signal?.addEventListener("abort", finish, { once: true });
			});
		}

		return { ok: true, reason: "completed", actors: snapshot() };
	}

	// -------------------------------------------------------------------------
	// stop_agent (tree ownership: stops target + all descendants)
	// -------------------------------------------------------------------------

	async stopAgent(
		callerPath: string,
		params: { target: string; removeWorkspace?: boolean },
	): Promise<{ ok: true; stopped: string[]; removedWorkspaces: string[] } | { ok: false; error: string }> {
		const resolved = this.resolveTargetPath(callerPath, params.target);
		if (!resolved.ok) return resolved;

		if (resolved.path === ROOT_PATH) {
			return { ok: false, error: "Cannot stop /root." };
		}

		// Collect subtree bottom-up (deepest descendants first)
		const subtree = this.store
			.getAllActors()
			.filter((a) => isAncestorOrSelf(resolved.path, a.path))
			.sort((a, b) => b.depth - a.depth);

		const stopped: string[] = [];
		const removedWorkspaces: string[] = [];

		for (const actor of subtree) {
			const liveActor = this.live.get(actor.path);
			if (liveActor) {
				liveActor.stopping = true;
				liveActor.runToken += 1;
				liveActor.unsubscribe();
				try {
					await liveActor.session.abort();
				} catch {
					// Best-effort abort
				}
				try {
					liveActor.session.dispose();
				} catch {
					// Best-effort dispose
				}
				this.live.delete(actor.path);
			}

			let workspaceToRemove = params.removeWorkspace ? actor.workspace : undefined;
			if (workspaceToRemove) {
				try {
					await removeIsolatedWorkspace(workspaceToRemove);
					removedWorkspaces.push(workspaceToRemove.name);
				} catch {
					workspaceToRemove = undefined;
				}
			}

			this.store.updateActor(actor.path, (r) => {
				r.status = "stopped";
				r.lastActiveTool = undefined;
				if (workspaceToRemove) {
					r.workspace = undefined;
					r.cwd = this.rootCwd;
				}
			});
			stopped.push(actor.path);
		}

		this.store.appendActivity({
			kind: "stop",
			from: callerPath,
			to: resolved.path,
			summary: `stopped ${stopped.length} actor(s)${removedWorkspaces.length > 0 ? ` (removed ${removedWorkspaces.length} workspace(s))` : ""}`,
		});

		this.emitChange();
		return { ok: true, stopped, removedWorkspaces };
	}

	// -------------------------------------------------------------------------
	// list_agents & board
	// -------------------------------------------------------------------------

	listAgents(options?: { prefix?: string; includeStopped?: boolean }): {
		liveSlotsUsed: number;
		maxLiveSlots: number;
		runningCount: number;
		maxConcurrent: number;
		actors: ActorSummaryPayload[];
	} {
		const counts = this.getCounts();
		const prefix = options?.prefix?.trim();
		const includeStopped = options?.includeStopped ?? true;

		const actors = this.store
			.getAllActors()
			.filter((a) => {
				if (!includeStopped && a.status === "stopped") return false;
				if (prefix && !a.path.startsWith(prefix)) return false;
				return true;
			})
			.map(toActorSummaryPayload);

		return {
			liveSlotsUsed: counts.liveSlotsUsed,
			maxLiveSlots: this.config.maxLiveSlots,
			runningCount: counts.runningCount,
			maxConcurrent: this.config.maxConcurrent,
			actors,
		};
	}

	boardOp(
		callerPath: string,
		params: { action: "read" | "write" | "delete"; key?: string; value?: string },
	):
		| { ok: true; version: number; entry?: BoardEntry; entries?: BoardEntry[]; deleted?: boolean }
		| { ok: false; error: string; version: number } {
		const state = this.store.getBoardState();

		if (params.action === "write") {
			const key = params.key?.trim();
			if (!key) return { ok: false, error: "board write requires a non-empty key.", version: state.version };
			if (typeof params.value !== "string") {
				return { ok: false, error: "board write requires a string value.", version: state.version };
			}
			const entry = this.store.setBoardEntry(key, params.value, callerPath);
			if (callerPath !== ROOT_PATH) {
				this.store.updateActor(callerPath, (r) => {
					r.lastSeenBoardVersion = entry.version;
				});
			}
			this.store.appendActivity({
				kind: "board",
				from: callerPath,
				summary: `board write "${key}" (v${entry.version})`,
				detail: params.value,
			});
			this.emitChange();
			return { ok: true, version: entry.version, entry };
		}

		if (params.action === "delete") {
			const key = params.key?.trim();
			if (!key) return { ok: false, error: "board delete requires a key.", version: state.version };
			const deleted = this.store.deleteBoardEntry(key);
			const nextVersion = this.store.getBoardState().version;
			if (deleted) {
				this.store.appendActivity({
					kind: "board",
					from: callerPath,
					summary: `board delete "${key}" (v${nextVersion})`,
				});
				this.emitChange();
			}
			return { ok: true, version: nextVersion, deleted };
		}

		// action === "read"
		if (callerPath !== ROOT_PATH) {
			this.store.updateActor(callerPath, (r) => {
				r.lastSeenBoardVersion = state.version;
			});
		}

		const key = params.key?.trim();
		if (key) {
			const entry = this.store.getBoardEntry(key);
			if (!entry) {
				return {
					ok: false,
					error: `Board key "${key}" not found. Existing keys: ${Object.keys(state.entries).join(", ") || "(none)"}.`,
					version: state.version,
				};
			}
			return { ok: true, version: state.version, entry };
		}

		const entries = Object.values(state.entries).sort((a, b) => a.key.localeCompare(b.key));
		return { ok: true, version: state.version, entries };
	}

	/**
	 * Build an append-only board delta notice for an actor if other actors have
	 * updated the board since `actor.lastSeenBoardVersion`. Never wakes idle actors.
	 */
	consumeBoardDeltaForActor(actorPath: string): string | undefined {
		const record = this.store.getActor(actorPath);
		if (!record) return undefined;

		const boardState = this.store.getBoardState();
		if (boardState.version <= record.lastSeenBoardVersion) return undefined;

		const changed = this.store
			.getBoardEntriesSince(record.lastSeenBoardVersion)
			.filter((entry) => entry.author !== actorPath);

		this.store.updateActor(actorPath, (r) => {
			r.lastSeenBoardVersion = boardState.version;
		});

		if (changed.length === 0) return undefined;

		const lines = ["<board_updates>"];
		for (const entry of changed) {
			const single = entry.value.replace(/\s+/g, " ").trim();
			if (single.length <= BOARD_INLINE_LIMIT) {
				lines.push(`- ${entry.key} (by ${entry.author}, v${entry.version}): ${single}`);
			} else {
				lines.push(
					`- ${entry.key} (by ${entry.author}, v${entry.version}): ${single.slice(0, BOARD_INLINE_LIMIT)}… [call board(action="read", key="${entry.key}") for full value]`,
				);
			}
		}
		lines.push("</board_updates>");
		return lines.join("\n");
	}

	// -------------------------------------------------------------------------
	// Compaction roster, inspection & shutdown
	// -------------------------------------------------------------------------

	buildCompactionRoster(): string | undefined {
		const actors = this.store.getAllActors().filter((a) => a.status !== "stopped");
		const boardEntries = Object.values(this.store.getBoardState().entries);
		if (actors.length === 0 && boardEntries.length === 0) return undefined;

		const lines = ["<subagents_roster>"];
		if (actors.length > 0) {
			lines.push("Active/idle subagent actors in this session (use list_agents / send_message / stop_agent):");
			for (const a of actors) {
				const summary = (a.status === "failed" ? a.lastError : a.lastSummary)?.replace(/\s+/g, " ").slice(0, 140);
				lines.push(
					`- ${a.path} [${a.status}] (${a.contextMode}${a.model ? `, ${a.model}` : ""}${a.workspace ? `, ${a.workspace.vcs}:${a.workspace.name}` : ""})${summary ? ` — ${summary}` : ""}`,
				);
			}
		}
		if (boardEntries.length > 0) {
			lines.push(`Shared board keys (use board action="read"): ${boardEntries.map((e) => e.key).join(", ")}`);
		}
		lines.push("</subagents_roster>");
		return lines.join("\n");
	}

	getTranscript(actorPath: string): { entries: TranscriptEntry[]; streamingText: string } {
		const liveActor = this.live.get(actorPath);
		if (liveActor) {
			return {
				entries: [...liveActor.transcript],
				streamingText: liveActor.streamingText,
			};
		}
		return {
			entries: this.store.loadTranscriptFromDisk(actorPath, MAX_TRANSCRIPT_IN_MEMORY),
			streamingText: "",
		};
	}

	async getActorDiff(actorPath: string): Promise<string> {
		const record = this.store.getActor(actorPath);
		if (!record) return `(unknown actor: ${actorPath})`;
		if (!record.workspace) return `(actor ${actorPath} uses the shared workspace — no isolated diff)`;
		return getWorkspaceDiff(record.workspace);
	}

	getActivity(limit = 120): ActivityEvent[] {
		return this.store.getActivity(limit);
	}

	private appendTranscript(liveActor: LiveActor, entry: TranscriptEntry): void {
		liveActor.transcript.push(entry);
		if (liveActor.transcript.length > MAX_TRANSCRIPT_IN_MEMORY) {
			liveActor.transcript.splice(0, liveActor.transcript.length - MAX_TRANSCRIPT_IN_MEMORY);
		}
	}

	async shutdown(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;

		if (this.rootPushTimer) {
			clearTimeout(this.rootPushTimer);
			this.rootPushTimer = undefined;
		}
		this.pendingRootPushes.length = 0;

		for (const liveActor of Array.from(this.live.values())) {
			liveActor.stopping = true;
			liveActor.unsubscribe();
			try {
				await liveActor.session.abort();
			} catch {
				// Best-effort abort
			}
			try {
				liveActor.session.dispose();
			} catch {
				// Best-effort dispose
			}
		}
		this.live.clear();

		// Mark any running actors as stopped on clean shutdown (workspaces stay intact so work is never lost)
		for (const actor of this.store.getAllActors()) {
			if (actor.status === "running") {
				this.store.updateActor(actor.path, (r) => {
					r.status = "stopped";
					r.lastActiveTool = undefined;
				});
			}
		}
		this.store.flushRegistry();
		this.store.cleanupEphemeral();
		this.notifyWaiters();
	}
}

function findLastAssistantMessage(session: AgentSession): AssistantMessage | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "assistant") return m as AssistantMessage;
	}
	return undefined;
}

function clampPushSummary(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_PUSH_SUMMARY_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_PUSH_SUMMARY_CHARS)}\n\n[Truncated ${trimmed.length - MAX_PUSH_SUMMARY_CHARS} chars — ask this actor via send_message or inspect its transcript for full details.]`;
}

function cloneSystemPromptOptions(options: BuildSystemPromptOptions): BuildSystemPromptOptions {
	return {
		...options,
		selectedTools: options.selectedTools ? [...options.selectedTools] : undefined,
		hiddenTools: options.hiddenTools ? [...options.hiddenTools] : undefined,
		toolSnippets: options.toolSnippets ? { ...options.toolSnippets } : undefined,
		toolGuidelines: options.toolGuidelines
			? Object.fromEntries(Object.entries(options.toolGuidelines).map(([k, v]) => [k, [...v]]))
			: undefined,
		promptGuidelines: options.promptGuidelines ? [...options.promptGuidelines] : undefined,
		sections: options.sections ? { ...options.sections } : undefined,
		contextFiles: options.contextFiles ? options.contextFiles.map((f) => ({ ...f })) : undefined,
		skills: options.skills ? [...options.skills] : undefined,
	};
}

function applyForkSystemPromptOptions(
	target: BuildSystemPromptOptions,
	source: BuildSystemPromptOptions,
): void {
	target.customPrompt = source.customPrompt;
	target.forceSystemPrompt = source.forceSystemPrompt;
	target.appendSystemPrompt = source.appendSystemPrompt;
	target.cwd = source.cwd;
	if (source.selectedTools) target.selectedTools = [...source.selectedTools];
	if (source.sections) target.sections = { ...source.sections };
	if (source.contextFiles) target.contextFiles = source.contextFiles.map((f) => ({ ...f }));
	if (source.skills) target.skills = [...source.skills];
	if (source.promptGuidelines) target.promptGuidelines = [...source.promptGuidelines];
	if (source.toolSnippets) target.toolSnippets = { ...source.toolSnippets };
	if (source.toolGuidelines) {
		target.toolGuidelines = Object.fromEntries(Object.entries(source.toolGuidelines).map(([k, v]) => [k, [...v]]));
	}
	if (source.hiddenTools) target.hiddenTools = [...source.hiddenTools];
}
