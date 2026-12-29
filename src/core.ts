import { appendFileSync } from "node:fs";
// Pure logic for pi-summarize: config, fallback lines, debounced activity tracker, auto-title rules.
// No pi runtime imports, so it runs under plain `node --test`.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface SummarizeConfig {
	/** "provider/id". Undefined means the session's current model. */
	model?: string;
	thinking: ThinkingLevel;
	activity: boolean;
	tuiBreadcrumbs: boolean;
	title: boolean;
	/** Shortest wait between live-line summaries while text or thinking streams. Tool starts don't wait for it. */
	intervalMs: number;
	/** Output token cap for one live-line summary or session title, including any thinking the model can't turn off. */
	maxTokens: number;
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

const flag = (value: unknown, fallback: boolean): boolean =>
	value === undefined || value === null ? fallback : !/^(0|false|off|no)$/i.test(String(value));

/** A whole number from 1 up to setTimeout's limit; anything else becomes the fallback. */
const count = (value: unknown, fallback: number): number => {
	const n = /^\s*\d+\s*$/.test(String(value)) ? Number(value) : 0;
	return n >= 1 && n <= 2 ** 31 - 1 ? n : fallback;
};

/** Env (PI_SUMMARIZE_*) wins over the "pi-summarize" key in settings.json. */
export function resolveConfig(settings: unknown, env: Record<string, string | undefined>): SummarizeConfig {
	const own = (settings as { "pi-summarize"?: Record<string, unknown> } | undefined)?.["pi-summarize"] ?? {};
	const model = env.PI_SUMMARIZE_MODEL ?? (typeof own.model === "string" ? own.model : undefined);
	const thinkingRaw = env.PI_SUMMARIZE_THINKING ?? own.thinking;
	const thinking = THINKING_LEVELS.find((level) => level === thinkingRaw) ?? "off";
	return {
		model: model?.trim() || undefined,
		thinking,
		activity: flag(env.PI_SUMMARIZE_ACTIVITY ?? own.activity, true),
		tuiBreadcrumbs: flag(env.PI_SUMMARIZE_TUI_BREADCRUMBS ?? own.tuiBreadcrumbs, false),
		title: flag(env.PI_SUMMARIZE_TITLE ?? own.title, true),
		intervalMs: count(env.PI_SUMMARIZE_INTERVAL_MS ?? own.intervalMs, 2000),
		maxTokens: count(env.PI_SUMMARIZE_MAX_TOKENS ?? own.maxTokens, 300),
	};
}

export interface ToolActivity {
	name: string;
	args?: Record<string, unknown>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const clip = (text: string, max: number): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	const cut = flat.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:\u2026]+$/, "")}\u2026`;
};
const baseName = (path: string): string => path.split("/").filter(Boolean).pop() ?? path;

/** Deterministic line used when the model is unavailable, slow, or fails. */
export function fallbackLine(tool?: ToolActivity): string {
	if (!tool) return "Thinking…";
	const args = tool.args ?? {};
	const path = str(args.path) ?? str(args.file_path) ?? str(args.file);
	const name = tool.name.toLowerCase();
	if (name === "bash") return "Working…"; // the command itself is noise; the model supplies the goal
	if (name === "read" && path) return `Reading ${baseName(path)}…`;
	if (name === "edit" && path) return `Editing ${baseName(path)}…`;
	if (name === "write" && path) return `Writing ${baseName(path)}…`;
	if (["grep", "find", "glob"].includes(name)) return `Searching ${clip(str(args.pattern) ?? path ?? "files", 30).replace(/…$/, "")}…`;
	if (name === "ls") return `Listing ${clip(path ?? "files", 30).replace(/…$/, "")}…`;
	return `Running ${tool.name}…`;
}

export const isGenericFallback = (line: string): boolean => /^(?:Working|Thinking|Running .+)…$/.test(line);

const ELAPSED = / · (?:\d+h ?)?(?:\d+m ?)?\d+s$/;

/** Tools whose own progress replaces the live line. Others (bash's raw log, subagents' "N tool uses...") don't. */
export const OWN_PROGRESS = new Set(["role_agent"]);

/**
 * A running tool's own progress (its onUpdate partial result) as a live line: the last non-empty line of its text,
 * without control characters, at most ~90 characters. Undefined for tools outside OWN_PROGRESS and for results
 * without text. A line that already ends in an elapsed time (" · 6m 20s") keeps it when clipped.
 */
export function progressLine(toolName: string, partialResult: unknown): string | undefined {
	if (!OWN_PROGRESS.has(toolName)) return undefined;
	const content = (partialResult as { content?: { type?: string; text?: unknown }[] } | undefined)?.content;
	if (!Array.isArray(content)) return undefined;
	const text = content.map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n");
	const last = text
		.slice(-400) // only the tail can hold the last line
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.split(/[\r\n]+/)
		.map((l) => l.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim())
		.filter(Boolean)
		.pop();
	if (!last) return undefined;
	const time = ELAPSED.exec(last)?.[0] ?? "";
	return time ? `${clip(last.slice(0, -time.length), 90 - time.length)}${time}` : clip(last, 90);
}

/** Placeholder shown on the live spinner only before a real summary exists for the run. */
export const DEFAULT_WORKING = "Working...";

/** Format a finished run's summary label, matching pi-web ("Worked 14s · 4 steps"). */
export function formatRunLabel(durationMs: number, steps: number): string {
	const secs = Math.round(Math.max(0, durationMs) / 1000);
	const worked = secs >= 60 ? `Worked ${Math.floor(secs / 60)}m ${secs % 60}s` : secs >= 1 ? `Worked ${secs}s` : "Worked";
	return [worked, steps > 0 ? `${steps} ${steps === 1 ? "step" : "steps"}` : ""].filter(Boolean).join(" · ");
}

/** A progress line plus the tool's elapsed time, unless the line already carries one. */
export const withElapsed = (line: string, secs: number): string => (ELAPSED.test(line) ? line : `${line} · ${secs}s`);

const words = (text: string): Set<string> =>
	new Set(text.toLowerCase().replace(/[^a-z0-9_\s-]/g, " ").split(/\s+/).filter((w) => w.length > 2));

/** True when two lines say essentially the same thing (word overlap), so the newer one adds nothing. */
export function similarLine(a: string | undefined, b: string): boolean {
	if (!a) return false;
	const x = words(a);
	const y = words(b);
	if (!x.size || !y.size) return a.trim() === b.trim();
	let shared = 0;
	for (const w of x) if (y.has(w)) shared++;
	return shared / Math.min(x.size, y.size) >= 0.75;
}

/** Accept one short line; reject anything over 12 words so the fallback is used instead. */
export function cleanLine(raw: string): string | undefined {
	const line = raw
		.split("\n")
		.map((s) => s.trim())
		.find(Boolean)
		?.replace(/^["'`*#>\-\s]+|["'`*\s]+$/g, "")
		.replace(/\.+$/, "");
	if (!line || line.split(/\s+/).length > 12) return undefined;
	if (/^same$/i.test(line)) return "SAME";
	return clip(line, 80);
}

const tail = (text: string, max: number): string => (text.length > max ? text.slice(-max) : text);

export interface ActivityRecord {
	text: string;
	at: number;
	turn: number;
	source: "model" | "fallback";
	toolCallIds: string[];
	/** The step's tool calls, for the expanded transcript view. */
	tools?: string[];
	/** This step merged into the previous breadcrumb: `text` repeats it, and these tool calls join its group. */
	continues?: true;
}

export interface TrackerOptions {
	/** Calls the side model. Must reject on failure and honor the signal. */
	complete(prompt: string, signal: AbortSignal): Promise<string>;
	/** Shows a line in the working indicator; undefined restores the default. */
	show(text: string | undefined): void;
	record(entry: ActivityRecord): void;
	/** Describe every tool-bearing step individually instead of collapsing repeated goals into SAME/continues. */
	describeEveryStep?: boolean;
	/** Shortest wait between summaries while text or thinking streams. */
	debounceMs?: number;
	timeoutMs?: number;
	/** How long turnEnd waits for the step's live line before using the fallback. */
	stepWaitMs?: number;
	/** Delay before a step's first summary, if debounceMs has already passed since the last one began. */
	firstDebounceMs?: number;
	/** While a tool runs with no new line, re-show the line with elapsed time this often. 0 disables. */
	heartbeatMs?: number;
}

// shortcut: temporary diagnostics, remove once the live line is verified.
const dbg = (o: Record<string, unknown>) => {
	const f = process.env.PI_SUMMARIZE_DEBUG;
	if (f) try { appendFileSync(f, JSON.stringify({ t: Date.now(), ...o }) + "\n"); } catch {}
};

export class ActivityTracker {
	private userPrompt?: string;
	private turn = 0;
	private tools: string[] = [];
	private lastTool?: ToolActivity;
	private text = "";
	private thinking = "";
	/** The current step (one model turn): its lead-in text and tool calls. */
	private step = { text: "", tools: [] as string[], ids: [] as string[] };
	private timer?: ReturnType<typeof setTimeout>;
	private inflight?: AbortController;
	private pending?: Promise<void>;
	/** Bumped by stop(), so a call from before it can't touch what comes after. */
	private seq = 0;
	/** Counts new activity; a summary is only worth a call when this moved since the last one. */
	private activity = 0;
	private summarized = 0;
	private startedAt = -Infinity;
	/** Activity arrived while a summary was running: run one more, on the latest activity, when it ends. */
	private held = false;
	/** turnEnd is waiting for the step's line, so the first line about the step is enough. */
	private ending = false;
	/** The last turn whose line came from a call that saw the step's lead-in or a tool call, not just early thinking. */
	private settledTurn = -1;
	private last?: string;
	private lastTurn = -1;
	/** The model's line for the current step, kept even when the display suppressed it. */
	private stepLine?: string;
	private flushedTurn = -1;
	/** The model judged the current step a continuation of the previous breadcrumb. */
	private continues = false;
	private lastSource: ActivityRecord["source"] = "fallback";
	/** Last recorded breadcrumb; survives across runs so a tool-only step can merge into it. */
	private crumb?: string;
	private stale = false;
	private toolSince?: number;
	private beat?: ReturnType<typeof setInterval>;
	/** The running tool's own latest progress line (display only), and that tool's call id. */
	private progress?: { id: string; line: string };

	private readonly opts: TrackerOptions;

	constructor(opts: TrackerOptions) {
		this.opts = opts;
	}

	/** New agent run: forget the previous run's activity and show the ellipsis placeholder until a summary arrives. */
	begin(userPrompt?: string): void {
		this.userPrompt = userPrompt;
		this.tools = [];
		this.lastTool = undefined;
		this.last = undefined;
		this.text = "";
		this.thinking = "";
		// Turn numbers restart with each run, so the last run's line must not pass for this run's.
		this.lastTurn = this.flushedTurn = this.settledTurn = -1;
		this.stepLine = undefined;
		this.continues = false;
		this.opts.show(DEFAULT_WORKING);
	}

	turnStart(turn: number): void {
		this.turn = turn;
		this.step = { text: "", tools: [], ids: [] };
	}

	thinkingDelta(delta: string): void {
		this.thinking = tail(this.thinking + delta, 400);
		this.activity++;
		this.schedule();
	}

	textDelta(delta: string): void {
		this.text = tail(this.text + delta, 600);
		this.step.text = tail(this.step.text + delta, 600);
		this.activity++;
		this.schedule();
	}

	/** Tool calls are the most informative boundary, so they summarize as soon as no other summary is running. */
	toolStart(toolCallId: string, name: string, args?: Record<string, unknown>): void {
		this.lastTool = { name, args };
		this.toolSince = Date.now();
		this.stale = true; // no heartbeat until this tool's line is decided
		this.startBeat();
		const call = `${name}(${clip(JSON.stringify(args ?? {}), 160)})`;
		this.tools = [...this.tools, call].slice(-4);
		this.step.tools.push(call);
		this.step.ids.push(toolCallId);
		this.activity++;
		this.kick();
	}

	/** A running tool reported progress: show it with the elapsed time instead of the step's summary. Not recorded. */
	toolUpdate(toolCallId: string, name: string, partialResult: unknown): void {
		const line = progressLine(name, partialResult);
		if (!line || !this.toolSince) return;
		this.progress = { id: toolCallId, line };
		this.opts.show(withElapsed(line, Math.round((Date.now() - this.toolSince) / 1000)));
	}

	toolEnd(toolCallId?: string): void {
		this.toolSince = undefined;
		if (this.progress && (!toolCallId || this.progress.id === toolCallId)) {
			this.progress = undefined;
			this.opts.show(this.last ?? DEFAULT_WORKING); // the normal line returns
		}
	}

	/**
	 * A step that ran tools ends: record one breadcrumb for the run summary and non-TUI hosts.
	 * Waits briefly for the step's live line unless it already has a good one; keeps the live line visible across turns until a newer summary replaces it.
	 */
	async turnEnd(): Promise<void> {
		const step = this.step;
		const turn = this.turn;
		if (!step.ids.length) return;
		if (this.pending && this.settledTurn !== turn) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			this.ending = true;
			await Promise.race([this.pending, new Promise((r) => (timer = setTimeout(r, this.opts.stepWaitMs ?? 2500)))]);
			this.ending = false;
			clearTimeout(timer);
		}
		// Reset only now: a held summary that started during the wait still needed this step's lead-in and tools.
		if (this.step === step) {
			this.step = { text: "", tools: [], ids: [] };
			this.clearTimer();
			this.held = false; // the step is over, so one more summary of it would be wasted
		}
		const fresh = this.stepLine !== undefined && this.lastTurn === turn;
		const line = fresh ? (this.stepLine as string) : fallbackLine(this.lastTool);
		const source = fresh ? this.lastSource : "fallback";
		const leadIn = step.text.trim() !== "";
		const continues = fresh && this.continues;
		dbg({ ev: "turnEnd", turn, line, source, fresh, continues: fresh && this.continues });
		// Thinking is never recorded: model reasoning as plain text in a session file can get later requests that read it blocked.
		const entry = { at: Date.now(), turn, toolCallIds: step.ids, tools: step.tools };
		if (!this.opts.describeEveryStep && this.crumb && (line === this.crumb || (!leadIn && (continues || source === "fallback" || similarLine(this.crumb, line))))) {
			// Recorded anyway, so hosts can group this step's tool calls under the breadcrumb it merged into.
			this.opts.record({ text: this.crumb, source, continues: true, ...entry });
			return;
		}
		this.crumb = line;
		this.opts.record({ text: line, source, ...entry });
	}

	/** Keeps the line visibly alive during long tools: same text plus elapsed seconds, display only. */
	private startBeat(): void {
		const every = this.opts.heartbeatMs ?? 5000;
		if (!every || this.beat) return;
		this.beat = setInterval(() => {
			if (!this.toolSince) return;
			const secs = Math.round((Date.now() - this.toolSince) / 1000);
			if (this.progress) this.opts.show(withElapsed(this.progress.line, secs));
			else if (this.last && !this.stale && secs >= 5) this.opts.show(`${this.last} · ${secs}s`);
		}, every);
		(this.beat as { unref?: () => void }).unref?.();
	}

	/** Agent run ended: drop pending work, cancel in-flight calls, restore the default line. */
	stop(): void {
		this.clearTimer();
		if (this.beat) clearInterval(this.beat);
		this.beat = undefined;
		this.toolSince = undefined;
		this.progress = undefined;
		this.inflight?.abort();
		this.inflight = undefined;
		this.held = false;
		this.seq++;
		this.last = undefined;
		this.opts.show(undefined);
	}

	/** Max-wait debounce: the first event in a window arms one flush, so long streams still update. */
	private schedule(): void {
		if (this.timer || this.held) return;
		let wait = this.opts.debounceMs ?? 2000;
		// A step's first line comes quickly so short thinking phases still get one; later updates are throttled.
		// Right after another call it still keeps the full distance, so quick steps don't double the calls.
		if (this.flushedTurn !== this.turn) {
			wait = Math.max(Math.min(this.opts.firstDebounceMs ?? 800, wait), wait - (Date.now() - this.startedAt));
		}
		this.timer = setTimeout(() => this.kick(), wait);
	}

	private clearTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** Summarize now, or right after the running summary: cancelling it would starve a model slower than the updates. */
	private kick(): void {
		this.clearTimer();
		if (this.summarized === this.activity) return;
		if (this.inflight) this.held = true;
		else this.pending = this.run();
	}

	/** One summary at a time, repeated while activity was held. Nothing awaits between two, so kick() can't slip in a second. */
	private async run(): Promise<void> {
		const seq = this.seq;
		do {
			this.held = false;
			this.flushedTurn = this.turn;
			this.summarized = this.activity;
			this.startedAt = Date.now();
			const turn = this.turn;
			const informed = this.step.text.trim() !== "" || this.step.ids.length > 0;
			const text = await this.summarize();
			dbg({ ev: "reply", turn, now: this.turn, text, stopped: seq !== this.seq, held: this.held, leadIn: this.step.text.length, crumb: this.crumb });
			if (seq !== this.seq) return; // stop() ended this run
			this.apply(turn, text);
			if (text && text !== "SAME" && turn === this.turn) {
				if (informed) this.settledTurn = turn;
				// The agent is waiting on turnEnd: settle for this line rather than make it wait for a second call.
				if (this.ending) this.held = false;
			}
		} while (this.held);
		this.inflight = undefined;
	}

	/** The model's line, or undefined when the call fails, times out, or returns nothing usable. */
	private async summarize(): Promise<string | undefined> {
		const ctl = new AbortController();
		this.inflight = ctl;
		const timeout = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 10_000);
		// Raced, so a call that ignores its signal can't hold up every later summary.
		const aborted = new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(new Error("aborted"))));
		try {
			return cleanLine(await Promise.race([this.opts.complete(this.prompt(), ctl.signal), aborted]));
		} catch {
			return undefined; // fail silently to the fallback line
		} finally {
			clearTimeout(timeout);
		}
	}

	/** Updates the live working line only; breadcrumbs are recorded per step in turnEnd. */
	private apply(turn: number, text: string | undefined): void {
		const same = text === "SAME";
		if (turn !== this.turn) {
			// The step this describes is over. Its line is still newer than the one on screen, so show it until the
			// current step has its own, but never count it as the current step's line (breadcrumb, heartbeat).
			if (text && !same) this.display(text, true);
			return;
		}
		if (!this.held) this.stale = false;
		if (this.lastTurn !== turn) [this.continues, this.stepLine] = [false, undefined];
		this.lastTurn = turn;
		if (same) {
			if (!this.opts.describeEveryStep) {
				this.continues = true;
				return; // nothing new to say; keep whatever is showing (possibly just the spinner)
			}
			text = undefined;
		} else if (text) {
			this.continues = false; // the latest answer saw the most of the step
		}
		const fallback = fallbackLine(this.lastTool);
		if (this.opts.describeEveryStep && text === this.crumb && !isGenericFallback(fallback)) text = undefined;
		const line = text ?? fallback;
		if (text || this.stepLine === undefined) {
			this.stepLine = line;
			this.lastSource = text ? "model" : "fallback";
		}
		this.display(line, text !== undefined);
	}

	private display(line: string, fromModel: boolean): void {
		if (line === this.last || (fromModel && similarLine(this.last, line))) return;
		// Generic "Working…" fallback never replaces an active summary (and begin() already shows "Working...").
		if (line === "Working…" || line === DEFAULT_WORKING) return;
		if (this.opts.describeEveryStep && !fromModel && isGenericFallback(line)) return;
		this.last = line;
		dbg({ ev: "show", line });
		if (!this.progress) this.opts.show(line); // a tool's own progress wins while it runs
	}

	private prompt(): string {
		const leadIn = this.step.text.trim();
		const describeEveryStep = this.opts.describeEveryStep;
		const tools = describeEveryStep ? this.step.tools.slice(-4) : this.tools;
		return [
			"You narrate the GOAL of a coding agent's current step, not the command it runs.",
			"Infer intent from the agent's lead-in for this step, the user's request, and the step's tool calls.",
			"Never name a shell command, flag, or tool; say why it is being run.",
			'Good: "Checking why the sync test fails", "Finding where titles get set", "Skipping re-renders when state is unchanged".',
			'Bad: "Running git status", "Running bash", "Reading core.ts".',
			"Reply with ONE line, at most 12 words, present-progressive.",
			"No quotes, no preamble, no trailing period. Output only the line.",
			"If the agent is waiting, polling, sleeping or retrying, name the goal it is waiting on (\"Publishing the package to npm\"), never the wait itself (\"Waiting on npm login\").",
			describeEveryStep ? 'Describe the current action and how it advances the goal, even if the goal is unchanged. Never reply SAME. Example: "Replaying the failing request to isolate the auth check".' : "",
			this.crumb && (describeEveryStep || leadIn) ? `Previous step: ${this.crumb}. Describe what is new in this step; do not repeat it.` : "",
			!describeEveryStep && this.crumb && !leadIn ? `Previous step: ${this.crumb}\nIf this step pursues the same goal, even reworded, reply exactly SAME.` : "",
			!describeEveryStep && !this.crumb && this.last && !leadIn ? `Current line: ${this.last}\nIf it still describes the work, reply exactly SAME.` : "",
			"",
			"<context>",
			this.userPrompt ? `User asked: ${clip(this.userPrompt, 300)}` : "",
			leadIn ? `Agent's lead-in for this step: ${clip(leadIn, 400)}` : "",
			tools.length ? `${describeEveryStep ? "Current" : "Recent"} tool calls (latest last): ${tools.join("; ")}` : "",
			!leadIn && this.text.trim() ? `Assistant text tail: ${clip(this.text, 600)}` : "",
			this.thinking.trim() ? `Thinking tail: ${clip(this.thinking, 300)}` : "",
			"</context>",
		]
			.filter(Boolean)
			.join("\n");
	}
}

/** Strip quotes/punctuation, keep 2–4 words. */
export function cleanTitle(raw: string): string | undefined {
	const line = raw
		.split("\n")
		.map((s) => s.trim())
		.find(Boolean)
		?.replace(/^["'`*#\s]+|["'`*.!?\s]+$/g, "");
	if (!line) return undefined;
	return clip(line.split(/\s+/).slice(0, 4).join(" "), 60);
}

export interface AutoTitleOptions {
	hasReply: boolean;
	/** True once pi-summarize has already named this session (see the "title" record). */
	alreadyTitled: boolean;
	getName(): string | undefined;
	setName(name: string): void;
	record(entry: { kind: "title"; text: string; auto: true; at: number }): void;
	complete(prompt: string): Promise<string>;
	firstUser?: string;
	firstAssistant?: string;
}

/** Names an unnamed session after its first reply. Never overwrites a name that exists before or during the call. */
export async function autoTitle(o: AutoTitleOptions): Promise<string | undefined> {
	if (!o.hasReply || o.alreadyTitled || o.getName()) return undefined;
	const prompt = [
		"Give a 2-4 word title for this coding session. Reply with only the title, no quotes.",
		"",
		`User: ${clip(o.firstUser ?? "", 500)}`,
		`Assistant: ${clip(o.firstAssistant ?? "", 500)}`,
	].join("\n");
	let title: string | undefined;
	try {
		title = cleanTitle(await o.complete(prompt));
	} catch {
		return undefined;
	}
	if (!title || o.getName()) return undefined;
	o.setName(title);
	o.record({ kind: "title", text: title, auto: true, at: Date.now() });
	return title;
}
