import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Point the store at a temp dir BEFORE importing modules that read paths.root.
const dir = mkdtempSync(path.join(tmpdir(), "pcj-timeline-"));
process.env.PI_CRON_JOBS_DIR = dir;

const store = await import("../src/core/store");
const extMod = await import("../extension/index");
const paths = await import("../src/core/paths");

const check = (at: string, result: "idle" | "run" | "error" = "idle") => ({ at, result, detail: "nothing to do (0.4s)" });

function exec(jobId: string, id: string, startedAt: string) {
	store.appendExecution({
		jobId,
		executionId: id,
		sessionId: `${jobId}__${id}`,
		startedAt,
		endedAt: startedAt,
		exitCode: 0,
		status: "success",
		reason: null,
		warning: false,
		logPath: "x",
	});
}

function job(id: string, precheck?: string) {
	store.upsertJob({
		id,
		name: id,
		prompt: "x",
		schedule: { kind: "cron", expr: "*/15 * * * *" },
		cwd: dir,
		threadMode: "per-execution",
		enabled: true,
		createdAt: "2026-01-01T00:00:00Z",
		timeoutMs: 600000,
		...(precheck ? { precheck } : {}),
	} as any);
}

test("check history is cut back to the newest entries once it outgrows its cap", () => {
	for (let i = 0; i < 30; i++) store.appendCheckHistory("trim", check(`2026-11-23T10:${String(i).padStart(2, "0")}:00Z`), { maxBytes: 1000, keep: 5 });
	const kept = store.readCheckHistory("trim");
	expect(kept.length).toBeLessThanOrEqual(5 + Math.ceil(1000 / 60)); // trimmed, then grew again
	expect(kept.at(-1)!.at).toBe("2026-11-23T10:29:00Z"); // the newest always survives
	expect(readFileSync(paths.checkHistoryFile("trim"), "utf8").length).toBeLessThanOrEqual(1000 + 100);
});

test("writeLastCheck keeps the last check and appends to the history", () => {
	store.writeLastCheck("both", check("2026-11-23T10:00:00Z"));
	store.writeLastCheck("both", check("2026-11-23T10:15:00Z", "run"));
	expect(store.readLastCheck("both")).toMatchObject({ at: "2026-11-23T10:15:00Z", result: "run" });
	expect(store.readCheckHistory("both").map((c) => c.result)).toEqual(["idle", "run"]);
});

test("timelineForJob merges idle checks with executions by time; run/error checks are left to the ledger", () => {
	exec("tl", "e1", "2026-11-23T10:15:05Z");
	store.writeLastCheck("tl", check("2026-11-23T10:00:05Z"));
	store.writeLastCheck("tl", check("2026-11-23T10:15:04Z", "run"));
	store.writeLastCheck("tl", check("2026-11-23T10:30:05Z"));
	store.writeLastCheck("tl", check("2026-11-23T10:45:05Z", "error"));
	const t = store.timelineForJob("tl");
	expect(t.map((e) => `${e.kind}@${e.at.slice(11, 16)}`)).toEqual(["check@10:00", "execution@10:15", "check@10:30"]);
});

// ---- /jobs executions view ----

function wire() {
	const commands: Record<string, any> = {};
	const pi = {
		on: () => {},
		registerCommand: (name: string, opts: any) => {
			commands[name] = opts;
		},
		registerTool: () => {},
		sendUserMessage: () => {},
	};
	(extMod.default as (pi: any) => void)(pi);
	return commands;
}

// Plain-select ctx (no TUI): answers each select() with picks[i], recording titles and options.
function ctx(picks: Array<(options: string[]) => string | undefined>) {
	const seen: Array<{ title: string; options: string[] }> = [];
	const notify: string[] = [];
	let i = 0;
	return {
		seen,
		notify,
		ctx: {
			hasUI: true,
			ui: {
				notify: (msg: string) => notify.push(msg),
				setStatus: () => {},
				select: async (title: string, options: string[]) => {
					seen.push({ title, options });
					return picks[i++]?.(options);
				},
				confirm: async () => false,
			},
		},
	};
}

const row = (prefix: string) => (o: string[]) => o.find((x) => x.startsWith(prefix));

test("/jobs: a precheck job offers its idle checks, mixed in newest first, and idle rows are inert", async () => {
	job("poller", "true");
	exec("poller", "p1", "2026-11-23T11:15:05Z");
	store.writeLastCheck("poller", check("2026-11-23T11:00:05Z"));
	store.writeLastCheck("poller", check("2026-11-23T11:15:04Z", "run"));
	store.writeLastCheck("poller", check("2026-11-23T11:30:05Z"));

	const c = ctx([
		row("poller ["), // job list
		row("◌ Show idle checks"), // executions only → toggle
		(o) => o.find((x) => x.includes("idle —")), // pick an idle row: inert
		() => undefined, // close
	]);
	await wire().jobs.handler("", c.ctx);

	const [, execsOnly, withIdle, again] = c.seen;
	expect(execsOnly!.title).toStartWith('Executions of "poller"');
	expect(execsOnly!.options).toContain("◌ Show idle checks (2)");
	expect(execsOnly!.options.some((o) => o.includes("idle —"))).toBe(false);

	expect(withIdle!.title).toStartWith('Runs and idle checks of "poller"');
	const rows = withIdle!.options.slice(1); // after "Hide idle checks"
	expect(withIdle!.options[0]).toBe("◌ Hide idle checks");
	expect(rows).toHaveLength(3);
	expect(rows[0]).toContain("· idle — nothing to do");
	expect(rows[1]).toContain("success");
	expect(rows[2]).toContain("· idle — nothing to do");
	// picking an idle row re-showed the same view
	expect(again!.title).toStartWith("Runs and idle checks");
});

test("/jobs: a precheck job that has only been idle opens on its checks instead of 'has not run yet'", async () => {
	job("quiet", "true");
	store.writeLastCheck("quiet", check("2026-11-23T12:00:05Z"));
	const c = ctx([row("quiet ["), () => undefined]);
	await wire().jobs.handler("", c.ctx);
	expect(c.notify.join("\n")).not.toContain("has not run yet");
	expect(c.seen[1]!.title).toStartWith('Runs and idle checks of "quiet"');
	expect(c.seen[1]!.options).toHaveLength(2); // hide toggle + the one check
});
