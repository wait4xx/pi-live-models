/**
 * Discovery helpers for pi-live-models: endpoint URL derivation, credential
 * resolution, static metadata lookup, and the model metadata merge ladder.
 *
 * Pure functions are exported for unit tests; the fs-backed lookups read
 * `models.json` / `models-store.json` from the pi agent directory.
 */
import fs from "node:fs";
import { modelsJsonPath, modelsStorePath, resolveConfigValue, type ModelDefaults, type ModelOverride, type ProviderEntry } from "./config.ts";
import { applyFilters, walkPath, type CompiledFilters, type FilterOutcome } from "./filters.ts";
import {
	CONTEXT_WINDOW_MAX,
	CONTEXT_WINDOW_MIN,
	MAX_TOKENS_MAX,
	MAX_TOKENS_MIN,
	normalizeModelKey,
	saneWindow,
	catalogLookup,
	type CatalogIndex,
	type CatalogModelEntry,
	type MetaSource,
} from "./catalog.ts";

export interface ModelDef {
	id: string;
	name: string;
	reasoning: boolean;
	input: string[];
	contextWindow: number;
	maxTokens: number;
	cost: Record<string, number>;
	compat?: Record<string, unknown>;
	api?: string;
	/** pi thinking-level -> provider effort string (or null = level unavailable). Inherited from static definitions when not overridden. */
	thinkingLevelMap?: Record<string, string | null>;
	/** Extra sampling params (pi model-level `samplingParams`). Inherited from static definitions when not overridden. */
	samplingParams?: Record<string, unknown>;
	/** Where contextWindow came from — surfaced by /live-models-test. */
	ctxSource?: MetaSource;
	/** Where maxTokens came from — surfaced by /live-models-test. */
	maxSource?: MetaSource;
}

/** Context pi passes to refreshModels(). */
export interface RefreshContext {
	signal?: AbortSignal;
	credential?: { key?: string };
}

const ZERO_COST: Record<string, number> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * Derive the models endpoint from a base URL:
 *   https://x          -> https://x/v1/models
 *   https://x/v1       -> https://x/v1/models
 *   https://x/api/v3/  -> https://x/api/v3/models
 */
export function buildModelsUrl(baseUrl: string): string {
	const base = baseUrl.replace(/\/+$/, "");
	return /\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`;
}

/**
 * Resolve an apiKey spec with pi's own config-value semantics: inline
 * `$VAR`/`${VAR}` interpolation, `$$`/`$!` literal escapes, a leading `!`
 * shell command, or a literal string. Returns undefined when the spec is
 * absent, a referenced env var is unset, or the command fails (never
 * throws) — so discovery authenticates with exactly the key the chat
 * path would send.
 */
export function resolveKeySpec(spec: unknown): string | undefined {
	if (typeof spec !== "string" || !spec) return undefined;
	return resolveConfigValue(spec);
}

/** `<PROVIDER_ID>` upper-cased, non-alnum -> `_`, suffixed `_API_KEY`. */
export function envKeyVarName(providerId: string): string {
	return `${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

export function envKeyFor(providerId: string): string | undefined {
	return process.env[envKeyVarName(providerId)];
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
	try {
		const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * Credential resolution for the discovery request, in order:
 *   1. entry `apiKey` spec
 *   2. `models.json` providers[id].apiKey (same spec syntax)
 *   3. env `<PROVIDER>_API_KEY`
 * (Level 0 — the /login credential from context — is checked by the caller.)
 */
export function resolveApiKey(providerId: string, entry: Pick<ProviderEntry, "apiKey">): string | undefined {
	const fromConfig = resolveKeySpec(entry.apiKey);
	if (fromConfig) return fromConfig;
	const modelsJson = readJsonSafe(modelsJsonPath());
	const providers = modelsJson?.providers as Record<string, { apiKey?: unknown }> | undefined;
	const fromModelsJson = resolveKeySpec(providers?.[providerId]?.apiKey);
	if (fromModelsJson) return fromModelsJson;
	return envKeyFor(providerId);
}

export interface FetchHeadersResult {
	/** Resolved header set (entry specs resolved, auth header synthesized). */
	headers: Record<string, string>;
	/** Human-readable notes for entry headers that could not be resolved. */
	dropped: string[];
}

/**
 * Build the header set for this extension's OWN fetches (model discovery,
 * probe): resolve entry header specs with pi's config-value semantics (an
 * unset env var drops that header, never an empty value), then mirror the
 * auth header pi's chat path would send for the provider's api family:
 *
 * - `anthropic-messages` → `x-api-key` + `anthropic-version` (pi's native
 *   anthropic auth); `Authorization: Bearer` only when `authHeader` is set
 * - everything else → `Authorization: Bearer <key>`, suppressed when the
 *   entry explicitly sets `authHeader: false` (escape hatch for gateways
 *   that authenticate via a custom header and reject a stray `Authorization`)
 *
 * An `Authorization` (or `x-api-key`) header already present in
 * `entry.headers` always wins over the synthesized one.
 */
export function buildFetchHeaders(
	entry: Pick<ProviderEntry, "headers" | "authHeader">,
	key: string | undefined,
	api: string | undefined,
): FetchHeadersResult {
	const headers: Record<string, string> = {};
	const dropped: string[] = [];
	const hasHeader = (name: string): boolean => Object.keys(headers).some((k) => k.toLowerCase() === name);
	for (const [name, value] of Object.entries(entry.headers ?? {})) {
		const resolved = resolveConfigValue(value);
		if (!resolved) dropped.push(`header "${name}" skipped (unresolved env/command spec)`); // pi drops falsy header values too
		else headers[name] = resolved;
	}
	if (api === "anthropic-messages") {
		if (key && !hasHeader("x-api-key")) headers["x-api-key"] = key;
		if (!hasHeader("anthropic-version")) headers["anthropic-version"] = "2023-06-01";
		if (entry.authHeader === true && key) headers.Authorization = `Bearer ${key}`; // pi's forced header overwrites (withConfiguredAuth)
	} else if (entry.authHeader === true && key) {
		headers.Authorization = `Bearer ${key}`; // forced, overwrites — mirrors pi's chat path
	} else if (key && entry.authHeader !== false && !hasHeader("authorization")) {
		headers.Authorization = `Bearer ${key}`;
	}
	return { headers, dropped };
}

/**
 * Mask a URL for display, error messages, and the on-disk cache: resolved
 * baseUrl/modelsUrl values may embed credentials as query parameters
 * (`?key=...`), userinfo, or fragments. Every query value is masked — this
 * is a display string only, never used for requests.
 */
export function redactUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.username || parsed.password) {
			parsed.username = "...";
			parsed.password = "";
		}
		for (const name of [...parsed.searchParams.keys()]) parsed.searchParams.set(name, "...");
		if (parsed.hash) parsed.hash = "...";
		return parsed.toString();
	} catch {
		return url;
	}
}

/** Static per-id metadata: models-store.json cache first, models.json wins. */
export function collectStaticById(providerId: string): Record<string, Record<string, unknown>> {
	const byId: Record<string, Record<string, unknown>> = {};
	const modelsJson = readJsonSafe(modelsJsonPath());
	const staticProvider = (modelsJson?.providers as Record<string, Record<string, unknown>> | undefined)?.[providerId];
	// Provider-level api/compat from models.json apply to BOTH static sources
	// (store snapshots and models.json models). Store snapshots are raw
	// pre-composition definitions, so we use model-level-wins semantics — the
	// same as pi's modelFromJson path for custom model definitions (pi's base-model
	// path mergeCompat is provider-wins per key; these snapshots are not base
	// models, and provider compat only fills keys the entry itself lacks).
	const hoist = (m: Record<string, unknown>): Record<string, unknown> => hoistProviderFields(m, staticProvider);
	const store = readJsonSafe(modelsStorePath());
	const storeModels = (store?.[providerId] as { models?: unknown[] } | undefined)?.models;
	for (const m of Array.isArray(storeModels) ? storeModels : []) {
		if (m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string") {
			byId[(m as { id: string }).id] = hoist(m as Record<string, unknown>);
		}
	}
	const jsonModels = (staticProvider as { models?: unknown[] } | undefined)?.models;
	for (const m of Array.isArray(jsonModels) ? jsonModels : []) {
		if (m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string") {
			byId[(m as { id: string }).id] = hoist(m as Record<string, unknown>);
		}
	}
	return byId;
}

/**
 * Merge provider-level `api`/`compat` into a static model entry; model-level
 * values win. `compat` merges per key with one level of nesting for pi's
 * special routing/template keys — mirroring pi's own `mergeCompat`. Exported
 * for tests.
 */
export function hoistProviderFields(model: Record<string, unknown>, provider: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!provider) return model;
	const hoisted: Record<string, unknown> = { ...model };
	if (hoisted.api === undefined && typeof provider.api === "string") hoisted.api = provider.api;
	if (isPlainObject(provider.compat)) {
		const modelCompat = isPlainObject(hoisted.compat) ? hoisted.compat : {};
		const merged: Record<string, unknown> = { ...provider.compat, ...modelCompat };
		for (const key of ["openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs"]) {
			const pv = provider.compat[key];
			const mv = modelCompat[key];
			// Deep-merge only when both sides are plain objects; otherwise the
			// shallow spread already applies per-key override (model value wins).
			if (isPlainObject(pv) && isPlainObject(mv)) merged[key] = { ...pv, ...mv };
		}
		hoisted.compat = merged;
	}
	return hoisted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick<T>(...values: unknown[]): T | undefined {
	for (const value of values) {
		if (value !== undefined && value !== null) return value as T;
	}
	return undefined;
}

/** Walk dotted key paths over the live endpoint item; first numeric hit wins. */
export function liveNumber(item: Record<string, unknown> | undefined, keyPaths: string[]): number | undefined {
	for (const keyPath of keyPaths) {
		const value = walkPath(item, keyPath);
		if (typeof value === "number") return value;
	}
	return undefined;
}

const CONTEXT_KEYS = ["context_length", "context_window", "max_context_tokens", "max_model_len", "maximum_context_length"];
const MAX_TOKENS_KEYS = ["max_completion_tokens", "max_tokens", "top_provider.max_completion_tokens", "top_provider.max_tokens"];

/**
 * Extract input modalities from a live model item. Recognizes OpenRouter-style
 * `architecture.input_modalities` / `architecture.modality` ("text+image->text"),
 * top-level `input_modalities`, and models.dev-style `modalities.input`.
 *
 * @param item - Raw `/models` list element.
 * @returns Supported input modalities restricted to pi's set ("text" / "image"),
 *   or undefined when the item states none.
 */
export function liveInputModalities(item: Record<string, unknown> | undefined): Array<"text" | "image"> | undefined {
	if (!item) return undefined;
	const candidates: unknown[] = [];
	if (isPlainObject(item.architecture)) {
		candidates.push(item.architecture.input_modalities);
		if (typeof item.architecture.modality === "string") {
			const left = item.architecture.modality.split("->")[0] ?? "";
			candidates.push(left.split("+"));
		}
	}
	candidates.push(item.input_modalities);
	if (isPlainObject(item.modalities)) candidates.push(item.modalities.input);
	for (const candidate of candidates) {
		if (!Array.isArray(candidate)) continue;
		const out: Array<"text" | "image"> = [];
		for (const raw of candidate) {
			if (typeof raw !== "string") continue;
			const v = raw.trim().toLowerCase();
			if (v === "text" && !out.includes("text")) out.push("text");
			if (v === "image" && !out.includes("image")) out.push("image");
		}
		if (out.length) return out;
	}
	return undefined;
}

/**
 * Derive a pi `thinkingLevelMap` from a catalog's advertised provider effort
 * values (e.g. ["low", "high", "max"]). Used only when no explicit map is
 * configured: levels the catalog does not list become `null` (pi hides them
 * instead of clamping to a neighbor), and `off` is `"none"` only when the
 * catalog advertises it.
 *
 * @param levels - Provider effort strings from the catalog (lower-cased).
 * @returns Complete seven-level pi map.
 */
export function thinkingLevelMapFromEffortLevels(levels: readonly string[]): Record<string, string | null> {
	const set = new Set(levels.map((v) => v.trim().toLowerCase()));
	const map: Record<string, string | null> = { off: set.has("none") ? "none" : set.has("off") ? "off" : null };
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		map[level] = set.has(level) ? level : null;
	}
	return map;
}

/** Fill missing/invalid cost keys with 0 for live-derived costs. Explicit config costs (override/static/defaults) pass through unchanged, preserving v0.1.0 semantics. */
function normalizeCost(cost: Record<string, number>): Record<string, number> {
	const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	return { input: num(cost.input), output: num(cost.output), cacheRead: num(cost.cacheRead), cacheWrite: num(cost.cacheWrite) };
}

/**
 * Extract OpenRouter-style live pricing into pi cost units ($/1M tokens).
 * `pricing.prompt` -> input, `pricing.completion` -> output,
 * `pricing.prompt_cache_read` -> cacheRead. Values are $/token strings
 * (numbers tolerated); non-finite/negative entries are ignored. A model
 * explicitly priced at "0" (free tier) is a valid live cost.
 */
export function liveCostFrom(item: Record<string, unknown> | undefined): Record<string, number> | undefined {
	const cost: Record<string, number> = {};
	// Strict decimal syntax — parseFloat would silently accept trailing garbage
	// ("0.5/token") and hex ("0x2") as valid prices.
	const NUMERIC = /^\d*\.?\d+(?:[eE][+-]?\d+)?$/;
	const add = (key: string, path: string): void => {
		const raw = walkPath(item, path);
		if (typeof raw !== "string" && typeof raw !== "number") return;
		const value = typeof raw === "number" ? raw : (NUMERIC.test(raw) ? Number.parseFloat(raw) : NaN);
		if (!Number.isFinite(value) || value < 0) return;
		cost[key] = value * 1e6;
	};
	add("input", "pricing.prompt");
	add("output", "pricing.completion");
	add("cacheRead", "pricing.prompt_cache_read");
	return Object.keys(cost).length ? cost : undefined;
}

/** First defined numeric candidate wins; records which layer it came from. */
function pickNumberWithSource(
	candidates: Array<[number | undefined, MetaSource]>,
	fallback: [number, MetaSource],
): { value: number; source: MetaSource } {
	for (const [value, source] of candidates) {
		if (typeof value === "number") return { value, source };
	}
	return { value: fallback[0], source: fallback[1] };
}

/**
 * Build one ModelDef. Merge ladder (low -> high):
 *   entry.defaults  <  static definition (models.json / models-store.json, by id)
 *   <  live endpoint hints  <  public catalog  <  entry.overrides[id]
 *
 * (Machine-fresh beats machine-stale: gateway-reported limits take precedence
 * over possibly outdated static catalogs; the community catalog beats gateways
 * because relays often stamp placeholder context lengths; explicit overrides
 * beat everything. Gateway values only pass through a sanity window —
 * non-integers, 0/negatives, and absurd magnitudes are treated as missing.)
 */
export function buildModel(
	id: string,
	liveItem: Record<string, unknown> | undefined,
	entry: Pick<ProviderEntry, "defaults" | "overrides" | "compat" | "api" | "costFromLive">,
	base: Record<string, unknown> | undefined,
	catalogEntry?: CatalogModelEntry,
): ModelDef {
	const defaults = (entry.defaults ?? {}) as ModelDefaults;
	const override = (entry.overrides?.[id] ?? {}) as ModelOverride;

	// Cost ladder — override always wins (key-level, highest); below that the
	// costFromLive policy decides:
	//   fill-zero (default): live pricing only when no other source defines cost;
	//   always: live pricing beats static/defaults KEY BY KEY — a live entry
	//          reporting only pricing.prompt keeps static output/cache prices;
	//   off: live pricing ignored entirely.
	const policy = entry.costFromLive ?? "fill-zero";
	const liveCost = policy === "off" ? undefined : liveCostFrom(liveItem);
	const explicit = pick<Record<string, number>>(override.cost, base?.cost as Record<string, number> | undefined, defaults.cost);
	let cost: Record<string, number>;
	if (policy === "always" && liveCost) {
		const lower = normalizeCost((base?.cost as Record<string, number> | undefined) ?? defaults.cost ?? {});
		cost = { ...lower, ...liveCost, ...(override.cost ?? {}) };
	} else {
		cost = explicit ?? (liveCost ? normalizeCost(liveCost) : undefined) ?? ZERO_COST;
	}

	const liveCtx = liveNumber(liveItem, CONTEXT_KEYS);
	const liveMax = liveNumber(liveItem, MAX_TOKENS_KEYS);
	const ctx = pickNumberWithSource(
		[
			[override.contextWindow, "override"],
			[catalogEntry?.contextWindow, "catalog"],
			[saneWindow(liveCtx, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX) ? liveCtx : undefined, "live"],
			[base?.contextWindow as number | undefined, "static"],
			[defaults.contextWindow, "defaults"],
		],
		[128_000, "fallback"],
	);
	const max = pickNumberWithSource(
		[
			[override.maxTokens, "override"],
			[catalogEntry?.maxTokens, "catalog"],
			[saneWindow(liveMax, MAX_TOKENS_MIN, MAX_TOKENS_MAX) ? liveMax : undefined, "live"],
			[base?.maxTokens as number | undefined, "static"],
			[defaults.maxTokens, "defaults"],
		],
		[32_768, "fallback"],
	);

	const liveInput = liveInputModalities(liveItem);
	const reasoning = pick<boolean>(
		override.reasoning,
		catalogEntry?.reasoning,
		base?.reasoning as boolean | undefined,
		defaults.reasoning,
		true,
	) as boolean;

	const model: ModelDef = {
		id,
		name: pick<string>(override.name, base?.name as string | undefined, liveItem?.name as string | undefined, liveItem?.display_name as string | undefined, id) as string,
		reasoning,
		input: pick<Array<"text" | "image">>(override.input, catalogEntry?.input, liveInput, base?.input as string[] | undefined, defaults.input, ["text"]) as string[],
		contextWindow: ctx.value,
		ctxSource: ctx.source,
		maxTokens: max.value,
		maxSource: max.source,
		cost,
	};

	// Merge compat key-by-key just like pi's getCompat(model.compat) does — an
	// override setting only supportsReasoningEffort must not wipe entry-level
	// maxTokensField. Priority: entry.compat < base.compat < override.compat.
	const compatLayers = [entry.compat, base?.compat, override.compat].filter((c): c is Record<string, unknown> => isPlainObject(c));
	if (compatLayers.length > 0) {
		const merged: Record<string, unknown> = {};
		for (const layer of compatLayers) {
			for (const [key, value] of Object.entries(layer)) {
				merged[key] = isPlainObject(merged[key]) && isPlainObject(value) ? { ...merged[key], ...value } : value;
			}
		}
		model.compat = merged;
	}

	const api = pick<string>(override.api, base?.api as string | undefined, entry.api);
	if (api) model.api = api;

	// thinkingLevelMap / samplingParams ride the same ladder as compat:
	// entry.defaults < static definition (models.json / models-store.json, by id)
	// < entry.overrides[id]. Without this, live-discovered models silently lose
	// the thinking-level mapping pi needs to translate its thinking levels
	// into provider effort strings (xhigh/max become unavailable, off breaks).
	const thinkingLevelMap = pick<Record<string, string | null>>(
		override.thinkingLevelMap,
		base?.thinkingLevelMap as Record<string, string | null> | undefined,
		defaults.thinkingLevelMap,
		// Catalog fallback: only when no explicit map exists AND the catalog
		// advertises effort values (and the model isn't marked non-reasoning).
		reasoning && catalogEntry?.effortLevels ? thinkingLevelMapFromEffortLevels(catalogEntry.effortLevels) : undefined,
	);
	if (thinkingLevelMap) model.thinkingLevelMap = thinkingLevelMap;

	const samplingParams = pick<Record<string, unknown>>(
		override.samplingParams,
		base?.samplingParams as Record<string, unknown> | undefined,
		defaults.samplingParams,
	);
	if (samplingParams) model.samplingParams = samplingParams;

	return model;
}

/** Extract a model id from a live endpoint item (`id` preferred, `name` fallback). */
function modelIdOf(record: Record<string, unknown>): string {
	if (typeof record.id === "string" && record.id) return record.id;
	if (typeof record.name === "string" && record.name) return record.name;
	return "";
}

export interface CatalogResult {
	/** Live-listed models that survived filters (metadata merged). */
	liveModels: ModelDef[];
	/** Filter outcomes for live items only (raw -> kept statistics). */
	outcomes: FilterOutcome[];
	/** Static-only models added by mergeStatic:"union" (already filtered). Empty otherwise. */
	staticModels: ModelDef[];
	/** Suspicious-metadata warnings (gateway vs catalog divergence, uniform gateway values). */
	warnings: string[];
}

/** Per-model metadata warnings shown by the commands are capped at this many lines. */
const WARNING_LIMIT = 6;

/** Gateway vs catalog context divergence at or above this ratio is flagged. */
const DIVERGENCE_RATIO = 4;

/**
 * Filter + merge the raw live items into a catalog. Pure function over its
 * inputs (no fs/network) — shared by live discovery, the offline-cache
 * rebuild path, and unit tests.
 */
export function buildCatalog(
	items: unknown[],
	opts: {
		entry: ProviderEntry;
		filters: CompiledFilters;
		staticById: Record<string, Record<string, unknown>>;
		/** Provider id, used in warning text. Defaults to "provider". */
		providerId?: string;
		/** Public catalog index; ignored when entry.catalog === false. */
		catalog?: CatalogIndex;
	},
): CatalogResult {
	const { entry, filters, staticById, providerId = "provider", catalog } = opts;
	const useCatalog = entry.catalog !== false && catalog !== undefined;
	const outcomes: FilterOutcome[] = [];
	const liveModels: ModelDef[] = [];
	const keptItems: Array<{ id: string; record: Record<string, unknown> }> = [];
	const seen = new Set<string>();
	for (const item of items) {
		const record: Record<string, unknown> = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
		const id = modelIdOf(record);
		if (!id) continue;
		if (seen.has(id)) continue; // duplicate live id (gateway alias): first wins
		seen.add(id);
		const outcome = applyFilters(id, filters, record);
		outcomes.push(outcome);
		if (outcome.kept) {
			keptItems.push({ id, record });
			liveModels.push(buildModel(id, record, entry, staticById[id], useCatalog ? catalogLookup(catalog!, id) : undefined));
		}
	}
	const warnings = collectWarnings(providerId, keptItems, useCatalog ? catalog : undefined);
	const staticModels: ModelDef[] = [];
	if (entry.mergeStatic === "union") {
		for (const [id, def] of Object.entries(staticById)) {
			if (seen.has(id)) continue;
			if (applyFilters(id, filters, def).kept) {
				staticModels.push(buildModel(id, undefined, entry, def, useCatalog ? catalogLookup(catalog!, id) : undefined));
			}
		}
	}
	return { liveModels, outcomes, staticModels, warnings };
}

/**
 * Flag suspicious gateway-reported context values. Two detectors:
 *   - divergence: gateway ctx vs public catalog ctx at >=4x (catalog on only);
 *   - uniform placeholder: >=3 kept models reporting the exact same ctx —
 *     the classic relay stamp. Both point the user at /live-models-fix.
 */
function collectWarnings(
	providerId: string,
	keptItems: Array<{ id: string; record: Record<string, unknown> }>,
	catalog: CatalogIndex | undefined,
): string[] {
	const warnings: string[] = [];
	// Abstained catalog matches first — they explain why no catalog
	// correction applies and hand the decision to the user.
	if (catalog) {
		for (const { id } of keptItems) {
			const signatures = catalog.divergent.get(normalizeModelKey(id));
			if (signatures === undefined) continue;
			const shown = signatures.slice(0, 3).join(" / ");
			const extra = signatures.length > 3 ? ` (+${signatures.length - 3} more)` : "";
			warnings.push(`⚠ ${id}: catalog match skipped — providers disagree (${shown}${extra}) — pin the correct value with /live-models-fix ${providerId} ${id} ctx=<n> [max=<n>]`);
		}
	}
	const ctxCounts = new Map<number, number>();
	for (const { id, record } of keptItems) {
		const liveCtx = liveNumber(record, CONTEXT_KEYS);
		if (!saneWindow(liveCtx, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX)) continue;
		ctxCounts.set(liveCtx, (ctxCounts.get(liveCtx) ?? 0) + 1);
		if (catalog) {
			const catCtx = catalogLookup(catalog, id)?.contextWindow;
			if (catCtx !== undefined) {
				const ratio = Math.max(liveCtx, catCtx) / Math.min(liveCtx, catCtx);
				if (ratio >= DIVERGENCE_RATIO) {
					warnings.push(`⚠ ${id}: gateway ctx=${liveCtx} vs public catalog ${catCtx} — fix: /live-models-fix ${providerId} ${id} ctx=${catCtx}`);
				}
			}
		}
	}
	for (const [value, count] of ctxCounts) {
		if (count >= 3) {
			warnings.push(`⚠ ${providerId}: ${count} model(s) share gateway ctx=${value} — likely a gateway placeholder (verify with /live-models-test, fix with /live-models-fix)`);
		}
	}
	if (warnings.length > WARNING_LIMIT) {
		warnings.length = WARNING_LIMIT;
		warnings.push(`... more warnings omitted`);
	}
	return warnings;
}
