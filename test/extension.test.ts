import { test, expect, beforeAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Point the store at a temp dir BEFORE importing modules that read paths.root.
const dir = mkdtempSync(path.join(tmpdir(), "pcj-ext-"));
process.env.PI_CRON_JOBS_DIR = dir;

// dynamic imports so the env is set first
const store = await import("../src/core/store");
const extMod = await import("../extension/index");
const paths = await import("../src/core/paths");

type Captured = { notify: Array<[string, string]>; status: Array<string | undefined> };

function fakeCtx(cap: Captured) {
	return {
		hasUI: true,
		ui: {
			notify: (msg: string, level: string) => cap.notify.push([msg, level]),
			setStatus: (_key: string, val: string | undefined) => cap.status.push(val),
			select: async () => undefined,
			confirm: async () => false,
		},
	};
}

// ctx whose select() answers each prompt in order, and whose confirm() says yes.
function scriptedCtx(cap: Captured, picks: Array<(options: string[]) => string | undefined>) {
	let i = 0;
	return {
		hasUI: true,
		ui: {
			notify: (msg: string, level: string) => cap.notify.push([msg, level]),
			setStatus: (_key: string, val: string | undefined) => cap.status.push(val),
			select: async (_title: string, options: string[]) => picks[i++]?.(options),
			confirm: async () => true,
		},
	};
}

function wire() {
	const handlers: Record<string, (e: any, c: any) => any> = {};
	const commands: Record<string, any> = {};
	const tools: Record<string, any> = {};
	const sent: Array<[string, unknown]> = [];
	const pi = {
		on: (ev: string, fn: any) => {
			handlers[ev] = fn;
		},
		registerCommand: (name: string, opts: any) => {
			commands[name] = opts;
		},
		registerTool: (def: any) => {
			tools[def.name] = def;
		},
		sendUserMessage: (msg: string, opts: unknown) => {
			sent.push([msg, opts]);
		},
	};
	(extMod.default as (pi: any) => void)(pi);
	return { handlers, commands, tools, sent };
}

// The job row ("Retry all" may sit above it).
const pickJob = (options: string[]) => options.find((o) => o.startsWith("Triage"));

beforeAll(() => {
	const job = {
		id: "triage",
		name: "Triage",
		prompt: "x",
		schedule: { kind: "cron", expr: "0 9 * * *" },
		cwd: dir,
		threadMode: "per-execution",
		enabled: true,
		createdAt: "2026-01-01T00:00:00Z",
		timeoutMs: 600000,
	};
	store.writeJobs([job as any]);
	store.appendExecution({
		jobId: "triage",
		executionId: "e1",
		sessionId: "triage__e1",
		startedAt: "2026-06-23T07:00:00Z",
		endedAt: "2026-06-23T07:00:30Z",
		exitCode: 0,
		status: "success",
		reason: null,
		warning: false,
		logPath: "x",
	});
	store.appendExecution({
		jobId: "triage",
		executionId: "e2",
		sessionId: "triage__e2",
		startedAt: "2026-06-23T08:00:00Z",
		endedAt: "2026-06-23T08:00:30Z",
		exitCode: 1,
		status: "failure",
		reason: "no room available",
		warning: false,
		logPath: "x",
	});
});

test("registers the /jobs command", () => {
	const { commands } = wire();
	expect(commands.jobs).toBeDefined();
	expect(typeof commands.jobs.handler).toBe("function");
});

test("session_start: a failure shows in the status bar, with no pop-up", async () => {
	store.writeState({ lastSeenTs: "2026-06-23T06:00:00Z" });
	const cap: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(cap));

	expect(cap.notify).toEqual([]);

	// status badge shows the failing job
	const status = cap.status.find((s) => typeof s === "string");
	expect(status).toBe("cron: 1 · 1 failing ⚠️");

	// lastSeen advanced past the newest execution
	expect(store.readState().lastSeenTs).toBe("2026-06-23T08:00:30Z");

	await handlers.session_shutdown!({}, fakeCtx(cap));
});

test("retry action spawns the wrapper for the job and stays in session", async () => {
	const marker = path.join(dir, "retry-args");
	const fakeBin = path.join(dir, "fake-pi-cron-jobs");
	writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s' "$*" > ${JSON.stringify(marker)}\n`);
	chmodSync(fakeBin, 0o755);
	process.env.PI_CRON_JOBS_BIN = fakeBin;

	const cap: Captured = { notify: [], status: [] };
	const { commands } = wire();
	const ctx = scriptedCtx(cap, [
		pickJob, // the job
		(options) => options[0], // newest execution
		(options) => options.find((o) => o.includes("Retry")), // action menu
	]);
	await commands.jobs!.handler("", ctx);

	expect(cap.notify.some(([msg]) => msg.includes("Retrying"))).toBe(true);
	for (let i = 0; i < 50 && !existsSync(marker); i++)
		await new Promise((r) => setTimeout(r, 50));
	expect(existsSync(marker)).toBe(true);
	expect(readFileSync(marker, "utf8").trim()).toBe("run triage");
	delete process.env.PI_CRON_JOBS_BIN;
});

test("no double-notify when nothing new since last seen", async () => {
	store.writeState({ lastSeenTs: "2026-06-23T09:00:00Z" });
	const cap: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(cap));
	expect(cap.notify.length).toBe(0);
	await handlers.session_shutdown!({}, fakeCtx(cap));
});

test("ignoring a failed execution clears it from the badge and the notice", async () => {
	const cap: Captured = { notify: [], status: [] };
	const { commands } = wire();
	const ctx = scriptedCtx(cap, [
		pickJob, // the job
		(options) => options[0], // newest execution (e2, the failure)
		(options) => options.find((o) => o.includes("Ignore")), // action menu
	]);
	await commands.jobs!.handler("", ctx);

	expect(store.readState().ignoredExecutionIds).toEqual(["e2"]);
	expect(cap.notify.some(([msg]) => msg.includes("no longer counts as failing"))).toBe(true);

	// the failure no longer drives the badge
	const after: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(after));

	expect(after.status.find((s) => typeof s === "string")).not.toContain("failing");
	await handlers.session_shutdown!({}, fakeCtx(after));
});

test("un-ignoring a failed execution brings it back into the badge", async () => {
	const cap: Captured = { notify: [], status: [] };
	const { commands } = wire();
	const ctx = scriptedCtx(cap, [
		pickJob,
		(options) => options.find((o) => o.includes("ignored")), // labelled as ignored
		(options) => options.find((o) => o.includes("Stop ignoring")),
	]);
	await commands.jobs!.handler("", ctx);

	expect(store.readState().ignoredExecutionIds).toEqual([]);

	const after: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(after));
	expect(after.status.find((s) => typeof s === "string")).toContain("1 failing");
	await handlers.session_shutdown!({}, fakeCtx(after));
});

test("missed runs (dark wake, offline) pop nothing up and do not count as failing", async () => {
	const missed = (executionId: string, startedAt: string, reason: string) =>
		store.appendExecution({
			jobId: "triage",
			executionId,
			sessionId: `triage__${executionId}`,
			startedAt,
			endedAt: startedAt,
			exitCode: null,
			status: "skipped",
			reason,
			warning: false,
			logPath: "x",
		});
	missed("e3", "2026-06-24T07:00:00Z", "dark wake — last sleep: Maintenance Sleep");
	missed("e3b", "2026-06-24T09:00:00Z", "offline — api.anthropic.com:443 unreachable for 90s");
	store.writeState({ lastSeenTs: "2026-06-24T06:00:00Z" });

	const cap: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(cap));

	expect(cap.notify).toEqual([]);
	expect(cap.status.find((s) => typeof s === "string")).toBe("cron: 1");
	await handlers.session_shutdown!({}, fakeCtx(cap));
});

test("an ordinary skip says nothing at session start (quiet runs stay quiet)", async () => {
	store.appendExecution({
		jobId: "triage",
		executionId: "e4",
		sessionId: "triage__e4",
		startedAt: "2026-06-25T07:00:00Z",
		endedAt: "2026-06-25T07:00:01Z",
		exitCode: null,
		status: "skipped",
		reason: "job disabled",
		warning: false,
		logPath: "x",
	});
	store.writeState({ lastSeenTs: "2026-06-25T06:00:00Z" });

	const cap: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(cap));

	expect(cap.notify).toEqual([]);
	await handlers.session_shutdown!({}, fakeCtx(cap));
});

// Menu options offered for one execution, picked by its label.
async function actionMenuFor(execMatch: (label: string) => boolean): Promise<string[]> {
	let seen: string[] = [];
	const cap: Captured = { notify: [], status: [] };
	const { commands } = wire();
	const ctx = scriptedCtx(cap, [
		pickJob, // the job
		(options) => options.find(execMatch),
		(options) => {
			seen = options;
			return undefined; // close the menu
		},
	]);
	await commands.jobs!.handler("", ctx);
	return seen;
}

test("a run with no saved conversation shows a note instead of Resume", async () => {
	// e4 ("job disabled" skip) is the newest execution and never wrote a session.
	const options = await actionMenuFor((label) => label.includes("skipped"));
	expect(options.some((o) => o.includes("No conversation to resume"))).toBe(true);
	expect(options.some((o) => o.includes("Resume conversation"))).toBe(false);
	expect(options.some((o) => o.includes("Retry"))).toBe(true);
});

test("a run with a saved conversation offers Resume", async () => {
	mkdirSync(paths.sessionsDir, { recursive: true });
	writeFileSync(path.join(paths.sessionsDir, "2026-06-23T07-00-00-000Z_triage__e1.jsonl"), "");
	const options = await actionMenuFor((label) => label.includes("success"));
	expect(options.some((o) => o.includes("Resume conversation"))).toBe(true);
	expect(options.some((o) => o.includes("No conversation"))).toBe(false);
});

// ---- Retry all ----

function addJobWithLast(id: string, last: Partial<Record<string, unknown>>) {
	store.upsertJob({
		id,
		name: id,
		prompt: "x",
		schedule: { kind: "cron", expr: "0 9 * * *" },
		cwd: dir,
		threadMode: "per-execution",
		enabled: true,
		createdAt: "2026-01-01T00:00:00Z",
		timeoutMs: 600000,
	} as any);
	store.appendExecution({
		jobId: id,
		executionId: `${id}-last`,
		sessionId: `${id}__last`,
		startedAt: "2026-06-26T07:00:00Z",
		endedAt: "2026-06-26T07:01:00Z",
		exitCode: 1,
		status: "failure",
		reason: "boom",
		warning: false,
		logPath: "x",
		...last,
	} as any);
}

test("Retry all runs every failed or interrupted job in one sequential batch", async () => {
	addJobWithLast("book", {});
	addJobWithLast("standup", { status: "skipped", reason: "offline — connection error (exited 1)" });
	addJobWithLast("mail", {});
	store.setExecutionIgnored("mail-last", true); // dismissed: left out
	addJobWithLast("busy", {});
	writeFileSync(path.join(paths.root, "busy.lock"), "1"); // run in flight: left out
	addJobWithLast("fine", { status: "success", reason: null }); // ok: left out

	const marker = path.join(dir, "retry-all-args");
	const fakeBin = path.join(dir, "fake-batch");
	writeFileSync(fakeBin, `#!/bin/sh\nprintf '%s' "$*" > ${JSON.stringify(marker)}\nsleep 2\n`);
	chmodSync(fakeBin, 0o755);
	process.env.PI_CRON_JOBS_BIN = fakeBin;

	let menu: string[] = [];
	const cap: Captured = { notify: [], status: [] };
	const { commands } = wire();
	await commands.jobs!.handler(
		"",
		scriptedCtx(cap, [
			(options) => {
				menu = options;
				return options.find((o) => o.includes("Retry all"));
			},
		]),
	);

	expect(menu[0]).toContain("Retry all failed (3)"); // book, standup, busy
	for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50));
	expect(readFileSync(marker, "utf8").trim()).toBe("run book standup");
	expect(cap.notify.some(([m]) => m.includes("one after the other"))).toBe(true);

	// A second click while the batch is still running does not start another.
	const again: Captured = { notify: [], status: [] };
	await commands.jobs!.handler(
		"",
		scriptedCtx(again, [(options) => options.find((o) => o.includes("Retry all"))]),
	);
	expect(again.notify.some(([m]) => m.includes("still running"))).toBe(true);

	delete process.env.PI_CRON_JOBS_BIN;
});

test("no Retry all entry when nothing needs it", async () => {
	for (const id of ["book", "standup", "busy"]) store.setExecutionIgnored(`${id}-last`, true);
	let menu: string[] = [];
	const { commands } = wire();
	await commands.jobs!.handler(
		"",
		scriptedCtx({ notify: [], status: [] }, [
			(options) => {
				menu = options;
				return undefined;
			},
		]),
	);
	expect(menu.some((o) => o.includes("Retry all"))).toBe(false);
});

// ---- tabbed /jobs picker ----

// ctx in TUI mode whose custom() drives the component with `keys`, then returns
// what it resolved to plus every screen it rendered.
function tuiCtx(cap: Captured, keys: string[], selects: string[]) {
	const KEYMAP: Record<string, string> = {
		"\r": "tui.select.confirm",
		"\x1b": "tui.select.cancel",
		"\x1b[A": "tui.select.up",
		"\x1b[B": "tui.select.down",
	};
	const screens: string[][] = [];
	const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };
	const keybindings = { matches: (data: string, id: string) => KEYMAP[data] === id };
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			notify: (msg: string, level: string) => cap.notify.push([msg, level]),
			setStatus: (_key: string, val: string | undefined) => cap.status.push(val),
			select: async (title: string) => {
				selects.push(title);
				return undefined;
			},
			confirm: async () => false,
			custom: (factory: any) =>
				new Promise((resolve) => {
					let result: unknown;
					let finished = false;
					const comp = factory({ requestRender: () => {} }, theme, keybindings, (r: unknown) => {
						finished = true;
						result = r;
					});
					screens.push(comp.render(200));
					for (const k of keys) {
						if (finished) break;
						comp.handleInput(k);
						screens.push(comp.render(200));
					}
					resolve(result);
				}),
		},
	};
	return { ctx, screens };
}

test("/jobs opens on the Scheduled tab; One-time lists one-shots, done ones flagged; old ones pruned", async () => {
	const once = (id: string, completedAt: string | null) =>
		store.upsertJob({
			id,
			name: id,
			prompt: "x",
			schedule: { kind: "once", at: "2026-11-11T12:00:00" },
			cwd: dir,
			threadMode: "per-execution",
			enabled: true,
			createdAt: "2026-01-01T00:00:00Z",
			timeoutMs: 600000,
			completedAt,
		} as any);
	once("lunch", new Date().toISOString());
	once("ancient", "2020-01-01T00:00:00Z"); // past the 30-day window
	store.appendExecution({
		jobId: "lunch",
		executionId: "lunch-1",
		sessionId: "lunch__1",
		startedAt: "2026-11-11T12:00:00Z",
		endedAt: "2026-11-11T12:01:00Z",
		exitCode: 0,
		status: "success",
		reason: null,
		warning: false,
		logPath: "x",
	});

	const selects: string[] = [];
	const { ctx, screens } = tuiCtx({ notify: [], status: [] }, ["\x1b[C", "\r"], selects);
	const { commands } = wire();
	await commands.jobs!.handler("", ctx);

	// first screen: Scheduled tab, cron jobs only
	const first = screens[0]!.join("\n");
	expect(first).toContain("Scheduled (6)");
	expect(first).toContain("One-time (1)");
	expect(first).toContain("All (7)");
	expect(first).toContain("Triage [0 9 * * *]");
	expect(first).not.toContain("lunch");

	// → One-time: the finished one-shot, flagged done; the expired one is gone
	const second = screens[1]!.join("\n");
	expect(second).toMatch(/> lunch \[@ .*\] — success · done/);
	expect(second).not.toContain("Triage");
	expect(store.getJob("ancient")).toBeUndefined();

	// enter opens that job's runs
	expect(selects[0]).toContain('Executions of "lunch"');
});

// ---- review inbox ----

function addReviewJob() {
	store.upsertJob({
		id: "mail",
		name: "Mail triage",
		prompt: "x",
		schedule: { kind: "cron", expr: "15 10 * * 1-5" },
		cwd: dir,
		threadMode: "per-execution",
		enabled: true,
		createdAt: "2026-01-01T00:00:00Z",
		timeoutMs: 600000,
		notify: "review",
	} as any);
}

function reviewExec(id: string, endedAt: string, extra: Record<string, unknown> = {}) {
	store.appendExecution({
		jobId: "mail",
		executionId: id,
		sessionId: `mail__${id}`,
		startedAt: endedAt,
		endedAt,
		exitCode: 0,
		status: "success",
		reason: null,
		warning: false,
		logPath: "x",
		review: "3 emails to answer",
		action: "Open ~/.pi/email-review/x/review.md in Plannotator",
		...extra,
	} as any);
}

test("review item: status bar, session notice, To review tab first, Run action, cron_review_done", async () => {
	addReviewJob();
	reviewExec("r1", "2026-11-10T10:20:00Z");

	// session start: the inbox is announced and shown in the status bar
	const cap: Captured = { notify: [], status: [] };
	const { handlers, commands, tools, sent } = wire();
	await handlers.session_start!({}, fakeCtx(cap));
	expect(cap.notify.some(([m, l]) => m.includes("📥 1 to review") && m.includes("3 emails to answer") && l === "info")).toBe(true);
	expect(cap.status).toContain("📥 3 emails to answer");
	await handlers.session_shutdown!({}, fakeCtx(cap));

	// /jobs opens on To review; Enter picks the item; Run action sends its prompt
	const selects: string[] = [];
	const { ctx, screens } = tuiCtx({ notify: [], status: [] }, ["\r"], selects);
	let actionMenu: string[] = [];
	ctx.ui.select = (async (title: string, options: string[]) => {
		selects.push(title);
		actionMenu = options;
		return options.find((o) => o.startsWith("▶ Run action"));
	}) as any;
	(ctx as any).isIdle = () => true;
	await commands.jobs!.handler("", ctx);
	expect(screens[0]!.join("\n")).toContain("To review (1)");
	expect(screens[0]!.join("\n")).toMatch(/> Mail triage · .* — 3 emails to answer/);
	expect(actionMenu[0]).toBe("▶ Run action in this session");
	expect(actionMenu).toContain("✓ Mark review done");
	expect(sent).toHaveLength(1);
	expect(sent[0]![0]).toContain("Open ~/.pi/email-review/x/review.md in Plannotator");
	expect(sent[0]![0]).toContain('cron_review_done with id "r1"');

	// the agent closes it
	const res = await tools.cron_review_done!.execute("t1", { id: "r1" }, undefined, undefined, fakeCtx(cap));
	expect(res.content[0].text).toContain("Marked done");
	expect(store.openReviews()).toHaveLength(0);
	await expect(
		tools.cron_review_done!.execute("t2", { id: "r1" }, undefined, undefined, fakeCtx(cap)),
	).rejects.toThrow("No open review item");
});

test("cron_review_done with no id closes the item of the current conversation", async () => {
	reviewExec("r2", "2026-11-11T10:20:00Z");
	const { tools } = wire();
	const ctx = { ...fakeCtx({ notify: [], status: [] }), sessionManager: { getSessionId: () => "mail__r2" } };
	await tools.cron_review_done!.execute("t", {}, undefined, undefined, ctx);
	expect(store.openReviews().map((e) => e.executionId)).not.toContain("r2");
});

test("live: a window announces new review items only; failures stay in the status bar", () => {
	const since = "2026-11-12T00:00:00Z";
	reviewExec("r3", "2026-11-12T10:00:00Z");
	reviewExec("q1", "2026-11-12T10:01:00Z", { review: null, action: null }); // quiet success
	store.appendExecution({
		jobId: "triage",
		executionId: "f1",
		sessionId: "triage__f1",
		startedAt: "2026-11-12T10:02:00Z",
		endedAt: "2026-11-12T10:02:30Z",
		exitCode: 0,
		status: "failure",
		reason: "no room available",
		warning: false,
		logPath: "x",
	});
	const cap: Captured = { notify: [], status: [] };
	const next = extMod.announceNewRuns(fakeCtx(cap), since);
	expect(cap.notify).toEqual([
		["📥 Mail triage — 3 emails to answer. /jobs", "info"],
	]);
	expect(next).toBe("2026-11-12T10:02:30Z");
	expect(store.readState().lastSeenTs).toBe("2026-11-12T10:02:30Z");

	// nothing new: nothing said
	const again: Captured = { notify: [], status: [] };
	expect(extMod.announceNewRuns(fakeCtx(again), next)).toBe(next);
	expect(again.notify).toEqual([]);
});

// ---- runs in flight ----

const watchMod = await import("../extension/watch-view");

function startRun(jobId: string, executionId: string) {
	return store.acquireLock(jobId, {
		executionId,
		sessionId: `${jobId}__${executionId}`,
		logPath: path.join(dir, `${executionId}.log`),
		startedAt: new Date(Date.now() - 125_000).toISOString(),
	})!;
}

test("runningExecutions lists live runs only; old-style and dead locks are ignored", () => {
	const release = startRun("triage", "live1");
	writeFileSync(
		path.join(paths.root, "ghost.lock"),
		JSON.stringify({ jobId: "ghost", executionId: "g", pid: 2 ** 22 + 12345, startedAt: "x" }),
	);
	const ids = store.runningExecutions().map((r) => r.executionId);
	expect(ids).toEqual(["live1"]); // busy.lock ("1") and the dead ghost are left out
	expect(store.acquireLock("triage")).toBeNull(); // still a lock
	release();
	expect(store.runningExecutions()).toEqual([]);
});

test("a lock left by a dead wrapper is taken over; a live or unreadable one is not", () => {
	const lock = (id: string) => path.join(paths.root, `${id}.lock`);
	const deadPid = 2 ** 22 + 12345;

	writeFileSync(lock("stale-json"), JSON.stringify({ jobId: "stale-json", pid: deadPid }));
	writeFileSync(lock("stale-old"), String(deadPid)); // pre-JSON format
	for (const id of ["stale-json", "stale-old"]) {
		const release = store.acquireLock(id, {
			executionId: `${id}-1`,
			sessionId: "s",
			logPath: "x",
			startedAt: new Date().toISOString(),
		});
		expect(release).not.toBeNull();
		expect(JSON.parse(readFileSync(lock(id), "utf8")).pid).toBe(process.pid);
		release!();
	}

	writeFileSync(lock("alive"), String(process.pid));
	expect(store.acquireLock("alive")).toBeNull();
	writeFileSync(lock("garbled"), "");
	expect(store.acquireLock("garbled")).toBeNull();
});

test("a running job shows in the status bar, its /jobs row and on top of its runs", async () => {
	const release = startRun("triage", "live2");
	try {
		const cap: Captured = { notify: [], status: [] };
		const { handlers, commands } = wire();
		await handlers.session_start!({}, fakeCtx(cap));
		expect(cap.status.find((s) => s?.startsWith("cron:"))).toMatch(/^cron: \d+ ●/);
		await handlers.session_shutdown!({}, fakeCtx(cap));

		let jobsMenu: string[] = [];
		let runsMenu: string[] = [];
		const ctx = scriptedCtx(cap, [
			(options) => {
				jobsMenu = options;
				return pickJob(options);
			},
			(options) => {
				runsMenu = options;
				return options[0]; // the run in flight
			},
			() => undefined, // the list again after watching
		]);
		await commands.jobs!.handler("", ctx);
		expect(jobsMenu.find((o) => o.startsWith("Triage"))).toContain("— ▶ running 2m");
		expect(runsMenu[0]).toMatch(/▶ running · 2m \d+s — enter to watch$/);
		expect(runsMenu[1]).not.toContain("running");
		// no TUI here: picking it says where the log is instead of opening the view
		expect(cap.notify.some(([m]) => m.includes("is running since") && m.includes("live2.log"))).toBe(true);
	} finally {
		release();
	}

	const after: Captured = { notify: [], status: [] };
	const { handlers } = wire();
	await handlers.session_start!({}, fakeCtx(after));
	expect(after.status.find((s) => s?.startsWith("cron:"))).not.toContain("●");
	await handlers.session_shutdown!({}, fakeCtx(after));
});

test("a wrapper waiting for a full wake shows as waiting, not running, and Retry leaves it alone", async () => {
	const release = store.acquireLock("triage", {
		executionId: "wait1",
		sessionId: "triage__wait1",
		logPath: path.join(dir, "wait1.log"),
		startedAt: new Date().toISOString(),
		waitingSince: new Date().toISOString(),
	})!;
	try {
		const cap: Captured = { notify: [], status: [] };
		const { handlers, commands } = wire();
		await handlers.session_start!({}, fakeCtx(cap));
		expect(cap.status.find((s) => s?.startsWith("cron:"))).not.toContain("●");
		await handlers.session_shutdown!({}, fakeCtx(cap));

		let jobsMenu: string[] = [];
		let runsMenu: string[] = [];
		const ctx = scriptedCtx(cap, [
			(options) => {
				jobsMenu = options;
				return pickJob(options);
			},
			(options) => {
				runsMenu = options;
				return options[1]; // newest finished run
			},
			(options) => options.find((o) => o.includes("Retry")),
		]);
		await commands.jobs!.handler("", ctx);
		expect(jobsMenu.find((o) => o.startsWith("Triage"))).toMatch(/— ⏸ waiting for wake since /);
		expect(runsMenu[0]).toContain("⏸ waiting for a full wake");
		expect(cap.notify.some(([m]) => m.includes("already waiting for a full wake"))).toBe(true);
	} finally {
		release();
	}
});

test("sessionBlocks shows prompt, text, tool calls and result heads; skips the rest", () => {
	const lines = [
		{ type: "session", id: "s" },
		{ type: "message", message: { role: "system", content: "sys" } },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "Book rooms" }] } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "a\nb\nc\nd" },
					{ type: "text", text: "Checking the calendar." },
					{ type: "toolCall", name: "bash", arguments: { command: "gcalcli\n agenda" } },
				],
			},
		},
		{
			type: "message",
			message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "1\n2\n3\n4\n5\n6" }] },
		},
		{ type: "custom", data: {} },
	];
	const jsonl = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"type":"mess`; // half-written tail
	expect(watchMod.sessionBlocks(jsonl)).toEqual([
		{ style: "accent", text: "▸ Book rooms" },
		{ style: "dim", text: "a\nb\n… (2 more lines)" },
		{ style: "text", text: "Checking the calendar." },
		{ style: "muted", text: "→ bash: gcalcli agenda" },
		{ style: "dim", text: "  1\n  2\n  3\n  4\n  … (2 more lines)" },
	]);
});

test("watch view: live conversation, then the final status once the run ends", async () => {
	const release = startRun("triage", "live3");
	const run = store.runningExecutions()[0]!;
	const sessionFile = path.join(dir, "live3.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "message", message: { role: "user", content: "Do it" } })}\n`,
	);

	const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };
	const keybindings = { matches: (data: string, id: string) => data === "\x1b" && id === "tui.select.cancel" };
	let comp: any;
	let closed = false;
	let overlay: unknown;
	const ctx = {
		ui: {
			custom: (factory: any, opts: any) => {
				overlay = opts?.overlay;
				return new Promise<void>((resolve) => {
					comp = factory({ requestRender: () => {}, terminal: { rows: 40 } }, theme, keybindings, () => {
						closed = true;
						resolve();
					});
				});
			},
		},
	};
	const done = watchMod.watchExecution(ctx, { jobName: "Triage", run, sessionFile: () => sessionFile });
	expect(overlay).toBe(true);
	let screen = comp.render(100).join("\n");
	expect(screen).toContain("Watching Triage · ▶ running 2m");
	expect(screen).toContain("▸ Do it");

	// the run ends: ledger record, lock released
	store.appendExecution({
		jobId: "triage",
		executionId: "live3",
		sessionId: run.sessionId,
		startedAt: run.startedAt,
		endedAt: new Date().toISOString(),
		exitCode: 0,
		status: "success",
		reason: null,
		warning: false,
		logPath: run.logPath,
	});
	release();
	await new Promise((r) => setTimeout(r, 1200)); // one poll
	screen = comp.render(100).join("\n");
	expect(screen).toContain("finished: success");

	comp.handleInput("\x1b");
	await done;
	expect(closed).toBe(true);
});