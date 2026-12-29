import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ActivityTracker, autoTitle, cleanLine, cleanTitle, fallbackLine, formatRunLabel, progressLine, resolveConfig, similarLine, withElapsed } from "../src/core.ts";

const flush = () => new Promise((r) => setImmediate(r));

/** Completion whose resolution the test controls. */
function deferred() {
	const calls: { prompt: string; signal: AbortSignal; resolve(t: string): void; reject(e: Error): void }[] = [];
	const complete = (prompt: string, signal: AbortSignal) =>
		new Promise<string>((resolve, reject) => calls.push({ prompt, signal, resolve, reject }));
	return { calls, complete };
}

function harness(complete: (p: string, s: AbortSignal) => Promise<string>, extra: { debounceMs?: number; stepWaitMs?: number; firstDebounceMs?: number } = {}) {
	const shown: (string | undefined)[] = [];
	const records: { text: string; source: string; toolCallIds: string[] }[] = [];
	const merged: { text: string; toolCallIds: string[] }[] = [];
	const tracker = new ActivityTracker({
		complete,
		show: (t) => shown.push(t),
		record: (r) => (r.continues ? merged : records).push(r),
		heartbeatMs: 0,
		...extra,
	});
	return { tracker, shown, records, merged };
}

describe("resolveConfig", () => {
	it("defaults: session model, thinking off, both features on", () => {
		assert.deepEqual(resolveConfig({}, {}), { model: undefined, thinking: "off", activity: true, tuiBreadcrumbs: false, title: true, intervalMs: 2000, maxTokens: 300 });
	});

	it("reads settings.json key and lets env override it", () => {
		const settings = { "pi-summarize": { model: "anthropic/claude-haiku-5-5", thinking: "low", tuiBreadcrumbs: true, title: false, intervalMs: 4000, maxTokens: 120 } };
		assert.deepEqual(resolveConfig(settings, {}), {
			model: "anthropic/claude-haiku-5-5",
			thinking: "low",
			activity: true,
			tuiBreadcrumbs: true,
			title: false,
			intervalMs: 4000,
			maxTokens: 120,
		});
		const env = { PI_SUMMARIZE_MODEL: "openai/x", PI_SUMMARIZE_TITLE: "1", PI_SUMMARIZE_ACTIVITY: "false", PI_SUMMARIZE_TUI_BREADCRUMBS: "0", PI_SUMMARIZE_INTERVAL_MS: "3000", PI_SUMMARIZE_MAX_TOKENS: "500" };
		assert.deepEqual(resolveConfig(settings, env), { model: "openai/x", thinking: "low", activity: false, tuiBreadcrumbs: false, title: true, intervalMs: 3000, maxTokens: 500 });
	});

	it("uses the default for a wait or cap that isn't a usable whole number", () => {
		for (const bad of ["0", "-5", "2.5", "soon", "", "99999999999", null, {}]) {
			const cfg = resolveConfig({ "pi-summarize": { intervalMs: bad, maxTokens: bad } }, {});
			assert.deepEqual([cfg.intervalMs, cfg.maxTokens], [2000, 300], JSON.stringify(bad));
		}
	});

	it("ignores an invalid thinking level", () => {
		assert.equal(resolveConfig({ "pi-summarize": { thinking: "turbo" } }, {}).thinking, "off");
	});
});

describe("cleanLine trailing dots", () => {
	it("strips trailing dots", () => {
		assert.equal(cleanLine("Reading files..."), "Reading files");
	});
});

describe("fallbackLine", () => {
	it("describes the tool in present-progressive form", () => {
		assert.equal(fallbackLine({ name: "read", args: { path: "/src/lib/files.js" } }), "Reading files.js…");
		assert.equal(fallbackLine({ name: "bash", args: { command: "npm test" } }), "Working…");
		assert.equal(fallbackLine({ name: "grep", args: { pattern: "a very long search pattern for things" } }), "Searching a very long search pattern…");
		assert.equal(fallbackLine({ name: "edit", args: { file_path: "a/b.ts" } }), "Editing b.ts…");
		assert.equal(fallbackLine({ name: "grep", args: { pattern: "TODO" } }), "Searching TODO…");
		assert.equal(fallbackLine({ name: "custom_thing" }), "Running custom_thing…");
		assert.equal(fallbackLine(undefined), "Thinking…");
	});
});

describe("cleanLine", () => {
	it("keeps one short line and strips quotes/trailing period", () => {
		assert.equal(cleanLine('"Checking the sync adapter…"\nextra'), "Checking the sync adapter…");
		assert.equal(cleanLine("Running the tests."), "Running the tests");
	});

	it("rejects empty or over-long output so the fallback is used", () => {
		assert.equal(cleanLine("   "), undefined);
		assert.equal(cleanLine("one two three four five six seven eight nine ten eleven twelve thirteen"), undefined);
	});
});

describe("ActivityTracker", () => {
	it("tool start summarizes immediately and records the model line with its tool call ids", async () => {
		const d = deferred();
		const { tracker, shown, records } = harness(d.complete);
		tracker.begin("fix sync");
		tracker.toolStart("t1", "read", { path: "src/sync.ts" });
		assert.equal(d.calls.length, 1);
		assert.match(d.calls[0].prompt, /User asked: fix sync/);
		d.calls[0].resolve("Checking the sync adapter…");
		await flush();
		assert.deepEqual(shown, ["Working...", "Checking the sync adapter…"]);
		assert.equal(records.length, 0); // breadcrumbs wait for the step to end
		await tracker.turnEnd();
		assert.equal(records[0].source, "model");
		assert.deepEqual(records[0].toolCallIds, ["t1"]);
	});

	it("falls back to a deterministic line when the model fails", async () => {
		const d = deferred();
		const { tracker, shown, records } = harness(d.complete);
		tracker.toolStart("t1", "bash", { command: "npm test" });
		d.calls[0].reject(new Error("boom"));
		await flush();
		assert.deepEqual(shown, [], "a generic fallback leaves the bare spinner");
		await tracker.turnEnd();
		assert.equal(records[0].source, "fallback");
	});

	it("falls back when the call exceeds the timeout", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const neverEnds = (_p: string, signal: AbortSignal) =>
			new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
		const { tracker, shown } = harness(neverEnds);
		tracker.toolStart("t1", "read", { path: "/a/files.js" });
		t.mock.timers.tick(10_000);
		await flush();
		assert.deepEqual(shown, ["Reading files.js…"]);
	});

	it("lets a running summary finish, then summarizes the latest activity once", async () => {
		const d = deferred();
		const { tracker, shown } = harness(d.complete);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.toolStart("t2", "read", { path: "b.ts" });
		tracker.toolStart("t3", "bash", { command: "npm test" });
		assert.equal(d.calls.length, 1, "newer tools wait");
		assert.equal(d.calls[0].signal.aborted, false);
		d.calls[0].resolve("Tracing the config loader");
		await flush();
		assert.equal(d.calls.length, 2, "one more call covers everything that was held");
		assert.match(d.calls[1].prompt, /b\.ts.*npm test/);
		d.calls[1].resolve("Running the suite");
		await flush();
		assert.deepEqual(shown, ["Tracing the config loader", "Running the suite"]);
		assert.equal(d.calls.length, 2);
	});

	it("a model slower than the updates still gets its lines shown and recorded", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const prompts: string[] = [];
		let aborted = 0;
		const slow = (prompt: string, signal: AbortSignal) =>
			new Promise<string>((resolve, reject) => {
				prompts.push(prompt);
				const answer = `Summarizing part number${prompts.length}`;
				setTimeout(() => resolve(answer), 4000);
				signal.addEventListener("abort", () => (aborted++, reject(new Error("aborted"))));
			});
		const { tracker, shown, records } = harness(slow);
		tracker.turnStart(0);
		for (let ms = 0; ms < 12_000; ms += 100) {
			tracker.thinkingDelta("hmm ");
			t.mock.timers.tick(100);
			await flush();
		}
		assert.equal(aborted, 0);
		// Starts at 0.8 s, 4.8 s and 8.8 s: back to back, never on top of each other.
		assert.equal(prompts.length, 3);
		assert.deepEqual(shown, ["Summarizing part number1", "Summarizing part number2"]);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.toolEnd("t1");
		const ending = tracker.turnEnd();
		t.mock.timers.tick(1000);
		await ending;
		assert.deepEqual(records.map((r) => [r.text, r.source]), [["Summarizing part number3", "model"]]);
		assert.equal(prompts.length, 3, "the step is over, so the held update is dropped");
		tracker.stop();
	});

	it("a line that arrives after its step ended shows until the new step has its own, and is not recorded for it", async () => {
		const d = deferred();
		const { tracker, shown, records } = harness(d.complete, { stepWaitMs: 5 });
		tracker.turnStart(0);
		tracker.textDelta("Find the loader:");
		tracker.toolStart("t1", "read", { path: "a.ts" });
		await tracker.turnEnd();
		tracker.turnStart(1);
		tracker.textDelta("Now run the tests:");
		tracker.toolStart("t2", "read", { path: "b.ts" });
		d.calls[0].resolve("Finding the config loader");
		await flush();
		assert.equal(shown.at(-1), "Finding the config loader");
		assert.match(d.calls[1].prompt, /lead-in for this step: Now run the tests/);
		await tracker.turnEnd();
		assert.deepEqual(records.map((r) => [r.text, r.source]), [["Reading a.ts…", "fallback"], ["Reading b.ts…", "fallback"]]);
		d.calls[1].resolve("Checking that the suite passes");
		await flush();
		assert.equal(shown.at(-1), "Checking that the suite passes");
		tracker.stop();
	});

	it("a late SAME or failure about an ended step changes nothing", async () => {
		for (const settle of [(c: any) => c.resolve("SAME"), (c: any) => c.reject(new Error("boom"))]) {
			const d = deferred();
			const { tracker, shown, records, merged } = harness(d.complete, { stepWaitMs: 5 });
			tracker.turnStart(0);
			tracker.toolStart("t1", "read", { path: "a.ts" });
			await tracker.turnEnd();
			tracker.turnStart(1);
			tracker.textDelta("Now the tests:");
			tracker.toolStart("t2", "read", { path: "b.ts" });
			settle(d.calls[0]);
			await flush();
			assert.deepEqual(shown, []);
			d.calls[1].resolve("Checking that the suite passes");
			await tracker.turnEnd();
			assert.deepEqual(records.map((r) => r.text), ["Reading a.ts…", "Checking that the suite passes"]);
			assert.deepEqual(merged, []);
			tracker.stop();
		}
	});

	it("a summary held into the step's end still sees that step's lead-in", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete, { stepWaitMs: 200 });
		tracker.turnStart(0);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.textDelta("Compare both loaders:");
		tracker.toolStart("t2", "read", { path: "b.ts" });
		const ending = tracker.turnEnd();
		d.calls[0].reject(new Error("boom"));
		await flush();
		assert.match(d.calls[1].prompt, /lead-in for this step: Compare both loaders/);
		d.calls[1].resolve("Comparing the two loaders");
		await ending;
		assert.deepEqual(records.map((r) => [r.text, r.source]), [["Comparing the two loaders", "model"]]);
	});

	it("turnEnd doesn't wait when the step already has a line from its lead-in", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete, { stepWaitMs: 60_000, firstDebounceMs: 1 });
		tracker.turnStart(0);
		tracker.textDelta("Check the loader:");
		await new Promise((r) => setTimeout(r, 10));
		d.calls[0].resolve("Checking the config loader");
		await flush();
		tracker.toolStart("t1", "read", { path: "a.ts" });
		assert.equal(d.calls.length, 2);
		await tracker.turnEnd();
		assert.equal(records[0].text, "Checking the config loader");
		tracker.stop();
	});

	it("a failed follow-up keeps the step's model line and its source", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete);
		tracker.turnStart(0);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.toolStart("t2", "read", { path: "b.ts" });
		d.calls[0].resolve("Comparing the two loaders");
		await flush();
		d.calls[1].reject(new Error("boom"));
		await tracker.turnEnd();
		assert.deepEqual(records.map((r) => [r.text, r.source]), [["Comparing the two loaders", "model"]]);
	});

	it("a new run never reuses the last run's line, though turn numbers restart", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete, { stepWaitMs: 5 });
		tracker.begin("first");
		tracker.turnStart(0);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		d.calls[0].resolve("Finding the config loader");
		await tracker.turnEnd();
		tracker.stop();
		tracker.begin("second");
		tracker.turnStart(0);
		tracker.textDelta("Now this:");
		tracker.toolStart("t2", "read", { path: "b.ts" });
		await tracker.turnEnd();
		assert.deepEqual(records.map((r) => r.text), ["Finding the config loader", "Reading b.ts…"]);
		tracker.stop();
	});

	it("no call when nothing changed since the last one", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const d = deferred();
		const { tracker } = harness(d.complete);
		tracker.toolStart("t1", "bash", {});
		d.calls[0].resolve("Running the suite");
		await flush();
		tracker.toolEnd("t1");
		t.mock.timers.tick(10_000);
		assert.equal(d.calls.length, 1);
	});

	it("a call that ignores its signal can't block later summaries", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const d = deferred(); // never settles by itself, not even on abort
		const { tracker, shown } = harness(d.complete);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.toolStart("t2", "read", { path: "b.ts" });
		t.mock.timers.tick(10_000);
		await flush();
		assert.equal(d.calls.length, 2);
		d.calls[1].resolve("Comparing the two loaders");
		await flush();
		assert.deepEqual(shown, ["Reading b.ts…", "Comparing the two loaders"]);
	});

	it("stop() also drops the held update, and a new run starts clean while the old call unwinds", async () => {
		const d = deferred();
		const { tracker, shown } = harness(d.complete);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		tracker.toolStart("t2", "read", { path: "b.ts" });
		tracker.stop();
		assert.equal(d.calls[0].signal.aborted, true);
		tracker.begin("next");
		tracker.toolStart("t3", "read", { path: "c.ts" });
		d.calls[0].resolve("Late line");
		await flush();
		assert.equal(d.calls.length, 2, "the held update was not run; only the new run's call");
		d.calls[1].resolve("Finding the new loader");
		await flush();
		assert.deepEqual(shown, [undefined, "Working...", "Finding the new loader"]);
		tracker.stop();
	});

	it("quick steps keep the full wait between streaming summaries; tool starts don't", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
		const d = deferred();
		const { tracker } = harness(d.complete, { debounceMs: 3000 });
		tracker.turnStart(0);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		d.calls[0].resolve("Finding the config loader");
		await tracker.turnEnd();
		tracker.turnStart(1);
		tracker.thinkingDelta("hmm");
		t.mock.timers.tick(2999);
		assert.equal(d.calls.length, 1);
		t.mock.timers.tick(1);
		assert.equal(d.calls.length, 2);
		d.calls[1].resolve("Planning the next change");
		await flush();
		tracker.toolStart("t2", "read", { path: "b.ts" });
		assert.equal(d.calls.length, 3);
		tracker.stop();
	});

	it("debounces text deltas into one call", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const d = deferred();
		const { tracker } = harness(d.complete, { firstDebounceMs: 2000 });
		tracker.begin("q");
		tracker.textDelta("a");
		tracker.textDelta("b");
		tracker.thinkingDelta("c");
		t.mock.timers.tick(1999);
		assert.equal(d.calls.length, 0);
		t.mock.timers.tick(1);
		assert.equal(d.calls.length, 1);
	});

	it("stop() cancels the pending timer, aborts in-flight work, and restores the default line", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const d = deferred();
		const { tracker, shown } = harness(d.complete);
		tracker.textDelta("a");
		t.mock.timers.tick(2000);
		tracker.stop();
		assert.equal(d.calls[0].signal.aborted, true);
		d.calls[0].resolve("Late line");
		await flush();
		assert.deepEqual(shown, [undefined]);
	});

	it("records one breadcrumb per step; a tool-only step with the same goal merges", async () => {
		const d = deferred();
		const { tracker, records, shown, merged } = harness(d.complete, { stepWaitMs: 50 });
		tracker.turnStart(0);
		tracker.textDelta("Profile the remainder:");
		tracker.toolStart("t1", "bash", {});
		assert.match(d.calls[0].prompt, /lead-in for this step: Profile the remainder/);
		d.calls[0].resolve("Profiling the remaining latency");
		await tracker.turnEnd();
		tracker.turnStart(1); // tool-only step, same goal
		tracker.toolStart("t2", "bash", {});
		assert.match(d.calls[1].prompt, /Previous step: Profiling the remaining latency/);
		d.calls[1].resolve("SAME");
		await tracker.turnEnd();
		tracker.turnStart(2); // new lead-in: always its own breadcrumb
		tracker.textDelta("Now skip re-render when state is unchanged:");
		tracker.toolStart("t3", "edit", {});
		d.calls[2].resolve("Skipping re-renders when state is unchanged");
		await tracker.turnEnd();
		assert.deepEqual(records.map((r) => r.text), ["Profiling the remaining latency", "Skipping re-renders when state is unchanged"]);
		assert.equal(shown.at(-1), "Skipping re-renders when state is unchanged", "live summary stays visible across turns until replaced or stopped");
		assert.deepEqual(records[1].toolCallIds, ["t3"]);
		assert.deepEqual(merged.map((r) => [r.text, r.toolCallIds]), [["Profiling the remaining latency", ["t2"]]], "the merged step names its breadcrumb and tools");
	});

	it("keeps the live summary visible across turns instead of flashing Working", async () => {
		const d = deferred();
		const { tracker, shown } = harness(d.complete, { stepWaitMs: 50 });
		tracker.begin("check config");
		tracker.turnStart(0);
		tracker.textDelta("Check it:");
		tracker.toolStart("t1", "read", { path: "a.ts" });
		d.calls[0].resolve("Checking the config loader");
		await tracker.turnEnd();
		tracker.turnStart(1);
		tracker.toolStart("t2", "bash", { command: "ls" });
		d.calls[1].reject(new Error("boom"));
		await flush();
		assert.deepEqual(shown, ["Working...", "Checking the config loader"]);
	});

	it("records the step's model line as its breadcrumb even when the display suppressed a duplicate", async () => {
		const d = deferred();
		const { tracker, records, shown } = harness(d.complete, { stepWaitMs: 50 });
		tracker.turnStart(0);
		tracker.textDelta("Check it:");
		tracker.toolStart("t1", "read", { path: "a.ts" });
		d.calls[0].resolve("Checking the config loader");
		await tracker.turnEnd();
		tracker.turnStart(1);
		tracker.textDelta("Now the other loader:");
		tracker.toolStart("t2", "read", { path: "b.ts" });
		d.calls[1].resolve("Checking the config loader");
		await tracker.turnEnd();
		assert.deepEqual(shown, ["Checking the config loader"], "the repeat was not re-shown and turnEnd never cleared it");
		assert.deepEqual(records.map((r) => [r.text, r.source]), [["Checking the config loader", "model"]], "identical line merges, never a fallback");
	});

	it("a step's first summary fires sooner than later ones", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const d = deferred();
		const { tracker } = harness(d.complete, { firstDebounceMs: 800, debounceMs: 2000 });
		tracker.turnStart(0);
		tracker.thinkingDelta("hmm");
		t.mock.timers.tick(799);
		assert.equal(d.calls.length, 0);
		t.mock.timers.tick(1);
		assert.equal(d.calls.length, 1);
	});

	it("never records the step's thinking", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete, { stepWaitMs: 20 });
		tracker.turnStart(0);
		tracker.thinkingDelta("private reasoning");
		tracker.toolStart("t1", "read", { path: "a/b.ts" });
		await tracker.turnEnd();
		assert.equal(records.length, 1);
		assert.ok(!JSON.stringify(records[0]).includes("private reasoning"));
	});

	it("turnEnd does not wait forever for a slow live line", async () => {
		const d = deferred();
		const { tracker, records } = harness(d.complete, { stepWaitMs: 20 });
		tracker.turnStart(0);
		tracker.toolStart("t1", "read", { path: "a/b.ts" });
		await tracker.turnEnd();
		assert.equal(records[0].text, "Reading b.ts…");
		assert.equal(records[0].source, "fallback");
	});

	it("does not re-show an identical line", async () => {
		const d = deferred();
		const { tracker, shown } = harness(d.complete);
		tracker.toolStart("t1", "read", { path: "a.ts" });
		d.calls[0].resolve("Reading a.ts");
		await flush();
		tracker.toolStart("t2", "read", { path: "a.ts" });
		d.calls[1].resolve("Reading a.ts");
		await flush();
		assert.deepEqual(shown, ["Reading a.ts"]);
	});
});

describe("autoTitle", () => {
	const base = () => {
		const state = { name: undefined as string | undefined, recorded: [] as unknown[] };
		const calls: string[] = [];
		return {
			state,
			calls,
			opts: {
				hasReply: true,
				alreadyTitled: false,
				getName: () => state.name,
				setName: (n: string) => (state.name = n),
				record: (e: unknown) => state.recorded.push(e),
				complete: async (p: string) => {
					calls.push(p);
					return '"Fix Sync Adapter."';
				},
				firstUser: "fix the sync adapter",
				firstAssistant: "On it.",
			},
		};
	};

	it("names an unnamed session after the first reply and records it as auto", async () => {
		const b = base();
		assert.equal(await autoTitle(b.opts), "Fix Sync Adapter");
		assert.equal(b.state.name, "Fix Sync Adapter");
		assert.equal(b.state.recorded.length, 1);
		assert.deepEqual(b.state.recorded[0], { kind: "title", text: "Fix Sync Adapter", auto: true, at: (b.state.recorded[0] as { at: number }).at });
	});

	it("does nothing before a reply, when already titled, or when a name exists", async () => {
		for (const patch of [{ hasReply: false }, { alreadyTitled: true }, { getName: () => "My name" }]) {
			const b = base();
			await autoTitle({ ...b.opts, ...patch });
			assert.equal(b.calls.length, 0);
			assert.equal(b.state.name, undefined);
		}
	});

	it("never overwrites a name the user sets while the title call runs", async () => {
		const b = base();
		b.opts.complete = async () => {
			b.state.name = "User name";
			return "Auto Title";
		};
		assert.equal(await autoTitle(b.opts), undefined);
		assert.equal(b.state.name, "User name");
	});

	it("fails silently when the model call throws", async () => {
		const b = base();
		b.opts.complete = async () => {
			throw new Error("no auth");
		};
		assert.equal(await autoTitle(b.opts), undefined);
		assert.equal(b.state.name, undefined);
		assert.equal(b.state.recorded.length, 0);
	});
});

describe("cleanTitle", () => {
	it("keeps at most four words", () => {
		assert.equal(cleanTitle("Refactor the big sync adapter module"), "Refactor the big sync");
		assert.equal(cleanTitle("**Sync Fix**"), "Sync Fix");
	});
});

describe("similarLine", () => {
	it("treats near-duplicate narration as the same", () => {
		assert.equal(similarLine("Tracing tool_execution_start events in the pi SDK", "Tracing tool_execution_start events in pi SDK"), true);
		assert.equal(similarLine("Reading files.js", "Running npm test"), false);
		assert.equal(similarLine(undefined, "Reading files.js"), false);
	});
});

describe("tool progress", () => {
	const part = (text: string) => ({ content: [{ type: "text", text }] });

	it("takes the last non-empty line without control characters", () => {
		assert.equal(progressLine("role_agent", part("starting\n\x1b[32mr/dev: Fixing tests\x1b[0m · 6m 20s\n\n")), "r/dev: Fixing tests · 6m 20s");
		assert.equal(progressLine("role_agent", part("10%\r50%\r\x07done 90%")), "done 90%");
		assert.equal(progressLine("role_agent", part(`${"old line\n".repeat(5000)}r/dev: newest`)), "r/dev: newest");
	});

	it("only for allowlisted tools, never without text", () => {
		assert.equal(progressLine("bash", part("npm test\nok 1")), undefined);
		assert.equal(progressLine("subagent", part("3 tool uses...")), undefined);
		assert.equal(progressLine("role_agent", { content: [{ type: "image" }] }), undefined);
		assert.equal(progressLine("role_agent", undefined), undefined);
		assert.equal(progressLine("role_agent", part("\n \n")), undefined);
	});

	it("caps at ~90 characters and keeps a trailing elapsed time", () => {
		const long = `r/dev: ${"word ".repeat(40)}· 12m 05s`;
		const line = progressLine("role_agent", part(long))!;
		assert.ok(line.length <= 90, line);
		assert.match(line, /… · 12m 05s$/);
		assert.ok(progressLine("role_agent", part("y".repeat(200)))!.length <= 90);
	});

	it("adds the elapsed time only when the line has none", () => {
		assert.equal(withElapsed("Downloading 40%", 42), "Downloading 40% · 42s");
		assert.equal(withElapsed("r/dev: running · 6m 20s", 42), "r/dev: running · 6m 20s");
	});

	it("shows while the tool runs and the normal line returns at its end; nothing is recorded", async () => {
		const { calls, complete } = deferred();
		const { tracker, shown, records } = harness(complete);
		tracker.toolStart("t1", "role_agent", { role: "r/dev" });
		calls[0]!.resolve("Delegating the fix to a role");
		await flush();
		assert.equal(shown.at(-1), "Delegating the fix to a role");
		tracker.toolUpdate("t1", "role_agent", part("r/dev: Fixing tests · 1m 05s"));
		assert.equal(shown.at(-1), "r/dev: Fixing tests · 1m 05s");
		tracker.toolUpdate("t1", "bash", part("raw log"));
		assert.equal(shown.at(-1), "r/dev: Fixing tests · 1m 05s");
		tracker.toolEnd("t1");
		assert.equal(shown.at(-1), "Delegating the fix to a role");
		assert.equal(records.length, 0);
		tracker.stop();
	});
});

it("formats finished run summary labels", () => {
	assert.equal(formatRunLabel(400, 1), "Worked · 1 step");
	assert.equal(formatRunLabel(14_200, 4), "Worked 14s · 4 steps");
	assert.equal(formatRunLabel(125_000, 7), "Worked 2m 5s · 7 steps");
});

it("a subagent tool's progress leaves the summarized line alone", async () => {
	const { calls, complete } = deferred();
	const { tracker, shown } = harness(complete);
	tracker.toolStart("s1", "subagent", { prompt: "explore" });
	calls[0]!.resolve("Exploring the sync code");
	await flush();
	const before = shown.length;
	tracker.toolUpdate("s1", "subagent", { content: [{ type: "text", text: "4 tool uses..." }] });
	tracker.toolEnd("s1");
	assert.equal(shown.length, before);
	assert.equal(shown.at(-1), "Exploring the sync code");
	tracker.stop();
});
