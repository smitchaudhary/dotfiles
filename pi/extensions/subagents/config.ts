import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir, type ScopedModel } from "@earendil-works/pi-coding-agent";
import {
	type BuiltinChildExtension,
	type ContextMode,
	DEFAULT_CONFIG,
	type IsolationMode,
	type SubagentsConfig,
	VALID_THINKING_LEVELS,
	type VcsPreference,
	type WidgetMode,
} from "./types.ts";

const CONFIG_FILENAME = "subagents.json";
const VALID_BUILTINS = new Set<BuiltinChildExtension>(["codemode", "tool_search", "mcp"]);
const VALID_WIDGET_MODES = new Set<WidgetMode>(["auto", "expanded", "collapsed", "hidden"]);

export interface LoadConfigResult {
	config: SubagentsConfig;
	warnings: string[];
	sources: string[];
}

function readJsonObject(filePath: string, warnings: string[]): Record<string, unknown> | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	try {
		const raw = fs.readFileSync(filePath, "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			warnings.push(`${filePath}: expected a JSON object, ignoring`);
			return undefined;
		}
		return parsed as Record<string, unknown>;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		warnings.push(`${filePath}: failed to parse (${msg})`);
		return undefined;
	}
}

function applyRawConfig(
	base: SubagentsConfig,
	raw: Record<string, unknown>,
	sourcePath: string,
	warnings: string[],
): SubagentsConfig {
	const next: SubagentsConfig = {
		...base,
		childExtensions: [...base.childExtensions],
		includeBuiltinsInChildren: [...base.includeBuiltinsInChildren],
	};

	if (raw.defaultContext !== undefined) {
		if (raw.defaultContext === "fork" || raw.defaultContext === "fresh") {
			next.defaultContext = raw.defaultContext as ContextMode;
		} else {
			warnings.push(`${sourcePath}: invalid defaultContext "${String(raw.defaultContext)}"`);
		}
	}

	if (raw.isolation !== undefined) {
		if (raw.isolation === "shared" || raw.isolation === "workspace") {
			next.isolation = raw.isolation as IsolationMode;
		} else {
			warnings.push(`${sourcePath}: invalid isolation "${String(raw.isolation)}"`);
		}
	}

	if (raw.vcs !== undefined) {
		if (raw.vcs === "auto" || raw.vcs === "jj" || raw.vcs === "git") {
			next.vcs = raw.vcs as VcsPreference;
		} else {
			warnings.push(`${sourcePath}: invalid vcs "${String(raw.vcs)}"`);
		}
	}

	const applyPositiveInt = (
		key: "maxDepth" | "maxLiveSlots" | "maxConcurrent",
		min: number,
		max: number,
	) => {
		const value = raw[key];
		if (value === undefined) return;
		if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
			next[key] = value;
		} else {
			warnings.push(`${sourcePath}: invalid ${key} (${String(value)}); expected integer in [${min}, ${max}]`);
		}
	};

	applyPositiveInt("maxDepth", 1, 10);
	applyPositiveInt("maxLiveSlots", 1, 128);
	applyPositiveInt("maxConcurrent", 1, 64);

	if (raw.pushCoalesceMs !== undefined) {
		if (typeof raw.pushCoalesceMs === "number" && Number.isFinite(raw.pushCoalesceMs) && raw.pushCoalesceMs >= 0) {
			next.pushCoalesceMs = Math.floor(raw.pushCoalesceMs);
		} else {
			warnings.push(`${sourcePath}: invalid pushCoalesceMs (${String(raw.pushCoalesceMs)})`);
		}
	}

	if (raw.maxTurnsPerActor !== undefined) {
		if (raw.maxTurnsPerActor === null) {
			next.maxTurnsPerActor = null;
		} else if (
			typeof raw.maxTurnsPerActor === "number" &&
			Number.isInteger(raw.maxTurnsPerActor) &&
			raw.maxTurnsPerActor >= 1
		) {
			next.maxTurnsPerActor = raw.maxTurnsPerActor;
		} else {
			warnings.push(`${sourcePath}: invalid maxTurnsPerActor (${String(raw.maxTurnsPerActor)})`);
		}
	}

	if (raw.maxCostUsd !== undefined) {
		if (raw.maxCostUsd === null) {
			next.maxCostUsd = null;
		} else if (typeof raw.maxCostUsd === "number" && Number.isFinite(raw.maxCostUsd) && raw.maxCostUsd > 0) {
			next.maxCostUsd = raw.maxCostUsd;
		} else {
			warnings.push(`${sourcePath}: invalid maxCostUsd (${String(raw.maxCostUsd)})`);
		}
	}

	if (raw.childExtensions !== undefined) {
		if (Array.isArray(raw.childExtensions) && raw.childExtensions.every((v) => typeof v === "string")) {
			next.childExtensions = raw.childExtensions.map((v) => v.trim()).filter(Boolean);
		} else {
			warnings.push(`${sourcePath}: childExtensions must be an array of strings`);
		}
	}

	if (raw.includeBuiltinsInChildren !== undefined) {
		if (Array.isArray(raw.includeBuiltinsInChildren)) {
			const filtered: BuiltinChildExtension[] = [];
			for (const entry of raw.includeBuiltinsInChildren) {
				if (typeof entry === "string" && VALID_BUILTINS.has(entry as BuiltinChildExtension)) {
					if (!filtered.includes(entry as BuiltinChildExtension)) {
						filtered.push(entry as BuiltinChildExtension);
					}
				} else {
					warnings.push(`${sourcePath}: unknown builtin extension "${String(entry)}"`);
				}
			}
			next.includeBuiltinsInChildren = filtered;
		} else {
			warnings.push(`${sourcePath}: includeBuiltinsInChildren must be an array`);
		}
	}

	if (raw.shortcut !== undefined) {
		if (raw.shortcut === null || raw.shortcut === "") {
			next.shortcut = null;
		} else if (typeof raw.shortcut === "string" && raw.shortcut.trim().length > 0) {
			next.shortcut = raw.shortcut.trim();
		} else {
			warnings.push(`${sourcePath}: invalid shortcut "${String(raw.shortcut)}"`);
		}
	}

	if (raw.widgetMode !== undefined) {
		if (typeof raw.widgetMode === "string" && VALID_WIDGET_MODES.has(raw.widgetMode as WidgetMode)) {
			next.widgetMode = raw.widgetMode as WidgetMode;
		} else {
			warnings.push(`${sourcePath}: invalid widgetMode "${String(raw.widgetMode)}" (expected auto|expanded|collapsed|hidden)`);
		}
	}

	if (raw.widgetMaxRows !== undefined) {
		if (
			typeof raw.widgetMaxRows === "number" &&
			Number.isInteger(raw.widgetMaxRows) &&
			raw.widgetMaxRows >= 1 &&
			raw.widgetMaxRows <= 30
		) {
			next.widgetMaxRows = raw.widgetMaxRows;
		} else {
			warnings.push(`${sourcePath}: invalid widgetMaxRows (${String(raw.widgetMaxRows)}); expected integer in [1, 30]`);
		}
	}

	if (next.maxConcurrent > next.maxLiveSlots) {
		next.maxConcurrent = next.maxLiveSlots;
	}

	return next;
}

export function loadConfig(options: {
	cwd: string;
	isProjectTrusted: boolean;
	agentDir?: string;
}): LoadConfigResult {
	const agentDir = options.agentDir ?? getAgentDir();
	const warnings: string[] = [];
	const sources: string[] = [];

	let config: SubagentsConfig = {
		...DEFAULT_CONFIG,
		childExtensions: [...DEFAULT_CONFIG.childExtensions],
		includeBuiltinsInChildren: [...DEFAULT_CONFIG.includeBuiltinsInChildren],
	};

	const globalPath = path.join(agentDir, CONFIG_FILENAME);
	const globalRaw = readJsonObject(globalPath, warnings);
	if (globalRaw) {
		config = applyRawConfig(config, globalRaw, globalPath, warnings);
		sources.push(globalPath);
	}

	if (options.isProjectTrusted) {
		const projectPath = path.join(options.cwd, CONFIG_DIR_NAME, CONFIG_FILENAME);
		if (path.resolve(projectPath) !== path.resolve(globalPath)) {
			const projectRaw = readJsonObject(projectPath, warnings);
			if (projectRaw) {
				config = applyRawConfig(config, projectRaw, projectPath, warnings);
				sources.push(projectPath);
			}
		}
	}

	return { config, warnings, sources };
}

export interface ParsedModelSpecResult {
	ok: true;
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
}

export interface ParsedModelSpecError {
	ok: false;
	error: string;
}

const THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);

/**
 * Parse a pi-style model specification:
 *   - `"provider/model-id"` (splits on the FIRST `/` so slashed IDs like
 *     `"command-code/deepseek/deepseek-v4-pro"` work cleanly)
 *   - `"provider/model-id:thinking"` (only strips `:suffix` if `suffix` is a valid thinking level)
 *   - `"model-id[:thinking]"` (unique bare model ID across available models)
 *   - `":thinking"` (keep parent's current model, change only thinking level)
 */
export function parseModelSpec(
	rawSpec: string,
	availableModels: readonly Model<Api>[],
	scopedModels: readonly ScopedModel[],
	fallbackModel?: Model<Api>,
): ParsedModelSpecResult | ParsedModelSpecError {
	const trimmed = rawSpec.trim();
	if (!trimmed) {
		return { ok: false, error: "Model specification cannot be empty." };
	}

	let modelPart = trimmed;
	let thinkingLevel: ThinkingLevel | undefined;

	const lastColon = trimmed.lastIndexOf(":");
	if (lastColon !== -1) {
		const candidateSuffix = trimmed.slice(lastColon + 1).toLowerCase();
		if (THINKING_SET.has(candidateSuffix)) {
			thinkingLevel = candidateSuffix as ThinkingLevel;
			modelPart = trimmed.slice(0, lastColon).trim();
		} else if (lastColon === 0) {
			return {
				ok: false,
				error: `Unknown thinking level ":${trimmed.slice(1)}". Valid levels: ${VALID_THINKING_LEVELS.join(", ")}.`,
			};
		}
	}

	// ":thinking" only — keep current model
	if (!modelPart) {
		if (!fallbackModel) {
			return { ok: false, error: "No active parent model to inherit when specifying only a thinking level." };
		}
		return { ok: true, model: fallbackModel, thinkingLevel };
	}

	// Candidate pool: prefer scopedModels when configured, else all availableModels
	const candidatePool: Model<Api>[] =
		scopedModels.length > 0 ? scopedModels.map((s) => s.model) : [...availableModels];

	const formatAvailableList = () => {
		const list = candidatePool
			.slice(0, 25)
			.map((m) => `${m.provider}/${m.id}`)
			.join(", ");
		const extra = candidatePool.length > 25 ? ` (+${candidatePool.length - 25} more)` : "";
		return list ? `${list}${extra}` : "(none configured)";
	};

	// 1. Exact full "provider/id" match (split on FIRST '/')
	const firstSlash = modelPart.indexOf("/");
	if (firstSlash > 0) {
		const provider = modelPart.slice(0, firstSlash);
		const modelId = modelPart.slice(firstSlash + 1);
		const exact = candidatePool.find((m) => m.provider === provider && m.id === modelId);
		if (exact) {
			return { ok: true, model: exact, thinkingLevel };
		}
		// Also check if `modelPart` itself is a bare slashed ID (e.g. "deepseek/deepseek-v4-pro")
		const bareSlashed = candidatePool.filter((m) => m.id === modelPart);
		if (bareSlashed.length === 1) {
			return { ok: true, model: bareSlashed[0], thinkingLevel };
		}
		if (bareSlashed.length > 1) {
			const choices = bareSlashed.map((m) => `${m.provider}/${m.id}`).join(", ");
			return {
				ok: false,
				error: `Ambiguous model "${modelPart}". Specify provider explicitly: ${choices}.`,
			};
		}
		// Check if it exists in availableModels outside scopedModels
		if (scopedModels.length > 0) {
			const unscopedExact = availableModels.find((m) => m.provider === provider && m.id === modelId);
			if (unscopedExact) {
				return {
					ok: false,
					error: `Model "${provider}/${modelId}" is not in the current scoped models. Allowed models: ${formatAvailableList()}.`,
				};
			}
		}
		return {
			ok: false,
			error: `Unknown or unavailable model "${modelPart}". Available models: ${formatAvailableList()}.`,
		};
	}

	// 2. Bare model ID match (must be unique)
	const bareMatches = candidatePool.filter((m) => m.id === modelPart);
	if (bareMatches.length === 1) {
		return { ok: true, model: bareMatches[0], thinkingLevel };
	}
	if (bareMatches.length > 1) {
		const choices = bareMatches.map((m) => `${m.provider}/${m.id}`).join(", ");
		return {
			ok: false,
			error: `Ambiguous model "${modelPart}". Specify provider/id: ${choices}.`,
		};
	}

	return {
		ok: false,
		error: `Unknown or unavailable model "${modelPart}". Available models: ${formatAvailableList()}.`,
	};
}
