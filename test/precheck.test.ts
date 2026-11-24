import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyPrecheck, precheckErrorReason, promptWithPrecheck } from "../src/core/precheck";

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");

test("classifyPrecheck: no output is idle, output runs, anything else is an error", () => {
	expect(classifyPrecheck(0, false, "")).toBe("idle");
	expect(classifyPrecheck(0, false, "  \n")).toBe("idle");
	expect(classifyPrecheck(0, false, "2 new")).toBe("run");
	// a crashed script must never read as "nothing to do"
	expect(classifyPrecheck(1, false, "")).toBe("error");
	expect(classifyPrecheck(0, true, "")).toBe("error");
	expect(classifyPrecheck(null, false, "x")).toBe("error");
});

test("precheckErrorReason quotes the last stderr line", () => {
	const r = { kind: "error" as const, exitCode: 2, timedOut: false, stdout: "", stderr: "Traceback\n  ...\nKeyError: 'ok'\n", durationMs: 5 };
	expect(precheckErrorReason(r)).toBe("precheck exited 2 — KeyError: 'ok'");
	expect(precheckErrorReason({ ...r, timedOut: true }, 120_000)).toBe("precheck timed out after 120s");
});

test("promptWithPrecheck appends the output in a tagged block", () => {
	expect(promptWithPrecheck("Do it", "a\nb\n")).toBe("Do it\n\n<precheck-output>\na\nb\n</precheck-output>");
});

// One temp store with a fake pi that records the prompt (its last argument).
function setup(precheck: string) {
	const dir = mkdtempSync(path.join(tmpdir(), "pcj-pre-"));
	const trace = path.join(dir, "trace");
	writeFileSync(
		path.join(dir, "jobs.json"),
		JSON.stringify([
			{
				id: "poll",
				name: "poll",
				prompt: "File the new items.",
				schedule: { kind: "cron", expr: "*/15 * * * *" },
				cwd: dir,
				threadMode: "per-execution",
				enabled: true,
				createdAt: "2026-01-01T00:00:00Z",
				timeoutMs: 30_000,
				precheck,
			},
		]),
	);
	const fakePi = path.join(dir, "fake-pi");
	writeFileSync(
		fakePi,
		`#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > ${JSON.stringify(trace)}\necho 'PI_JOB_STATUS: success'\n`,
	);
	chmodSync(fakePi, 0o755);
	const run = () =>
		spawnSync(process.execPath, [CLI, "run", "poll", "--json"], {
			encoding: "utf8",
			env: { ...process.env, PI_CRON_JOBS_DIR: dir, PI_BIN: fakePi, PI_CRON_JOBS_NET_HOST: "off" },
		});
	const ledger = () => {
		const f = path.join(dir, "executions.jsonl");
		return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
	};
	const lastCheck = () => JSON.parse(readFileSync(path.join(dir, "checks", "poll.json"), "utf8"));
	return { dir, trace, run, ledger, lastCheck };
}

test("an idle precheck starts no pi and writes no ledger entry", () => {
	const s = setup("test -n \"$PI_CRON_JOB_ID\"");
	const res = s.run();
	expect(res.status).toBe(0);
	expect(JSON.parse(res.stdout)).toMatchObject({ jobId: "poll", status: "idle" });
	expect(existsSync(s.trace)).toBe(false);
	expect(s.ledger()).toEqual([]);
	expect(s.lastCheck()).toMatchObject({ result: "idle" });
	expect(existsSync(path.join(s.dir, "poll.lock"))).toBe(false);
});

test("executions --all lists idle checks between runs, oldest first", () => {
	const s = setup("true");
	expect(s.run().status).toBe(0); // idle
	const jobs = JSON.parse(readFileSync(path.join(s.dir, "jobs.json"), "utf8"));
	jobs[0].precheck = "echo work";
	writeFileSync(path.join(s.dir, "jobs.json"), JSON.stringify(jobs));
	expect(s.run().status).toBe(0); // runs pi

	const cli = (...args: string[]) =>
		spawnSync(process.execPath, [CLI, "executions", "poll", ...args], {
			encoding: "utf8",
			env: { ...process.env, PI_CRON_JOBS_DIR: s.dir },
		});
	// the history has both checks; the timeline keeps only the idle one, since
	// the one that found work is the execution itself
	const history = readFileSync(path.join(s.dir, "checks", "poll.jsonl"), "utf8").trim().split("\n");
	expect(history.map((l) => JSON.parse(l).result)).toEqual(["idle", "run"]);
	const timeline = JSON.parse(cli("--all", "--json").stdout);
	expect(timeline.map((t: any) => t.kind)).toEqual(["check", "execution"]);
	expect(timeline[0].check).toMatchObject({ result: "idle" });
	expect(timeline[1].exec).toMatchObject({ status: "success" });

	const text = cli("--all").stdout.trimEnd().split("\n");
	expect(text[0]).toMatch(/^ {2}\S+ {2}idle — nothing to do \(\d+\.\ds\)$/);
	expect(text[1]).toContain("success");
	// without --all: the ledger only, as before
	expect(JSON.parse(cli("--json").stdout)).toHaveLength(1);
});

test("precheck output starts pi with the output appended to the prompt", () => {
	const s = setup("echo '2 new: C1:1.0 C2:2.0'");
	const res = s.run();
	expect(res.status).toBe(0);
	expect(JSON.parse(res.stdout)).toMatchObject({ status: "success" });
	expect(readFileSync(s.trace, "utf8")).toBe(
		"File the new items.\n\n<precheck-output>\n2 new: C1:1.0 C2:2.0\n</precheck-output>",
	);
	const [exec] = s.ledger();
	expect(exec.status).toBe("success");
	expect(readFileSync(exec.logPath, "utf8")).toContain("# pi-cron-jobs precheck");
	expect(s.lastCheck()).toMatchObject({ result: "run" });
});

test("a failing precheck is a failed run with the error, and pi never starts", () => {
	const s = setup("echo partial; echo 'token expired' >&2; exit 3");
	const res = s.run();
	expect(res.status).toBe(0);
	const exec = JSON.parse(res.stdout);
	expect(exec).toMatchObject({ status: "failure", reason: "precheck exited 3 — token expired", exitCode: 3 });
	expect(existsSync(s.trace)).toBe(false);
	expect(s.ledger()).toHaveLength(1);
	const log = readFileSync(exec.logPath, "utf8");
	expect(log).toContain("partial");
	expect(log).toContain("token expired");
	expect(s.lastCheck()).toMatchObject({ result: "error" });
});

test("a precheck job whose previous run is still in flight is idle, not an overlap skip", () => {
	const s = setup("echo work");
	// a live pid holds the lock: this test process
	writeFileSync(path.join(s.dir, "poll.lock"), JSON.stringify({ jobId: "poll", pid: process.pid }));
	const res = s.run();
	expect(JSON.parse(res.stdout)).toMatchObject({ status: "idle", detail: "previous run still in progress" });
	expect(existsSync(s.trace)).toBe(false);
	expect(s.ledger()).toEqual([]);
});
