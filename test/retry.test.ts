import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_ATTEMPTS, retryDeadline, retryNote } from "../src/core/run";
import type { Execution, Job, RunningExecution } from "../src/core/types";

// ---- retryDeadline ----

const job: Job = {
	id: "j",
	name: "J",
	prompt: "x",
	schedule: { kind: "cron", expr: "15 10,14 * * 1-5" },
	cwd: "/tmp",
	threadMode: "per-execution",
	enabled: true,
	createdAt: "2026-01-01T00:00:00Z",
	timeoutMs: 600_000,
};
const H = 3600_000;

test("retryDeadline: off unless set, and never for a precheck job", () => {
	const now = new Date(2026, 11, 2, 10, 15, 5);
	expect(retryDeadline(job, now)).toBeNull();
	expect(retryDeadline({ ...job, retryMissed: 6 * H, precheck: "true" }, now)).toBeNull();
});

test("retryDeadline: the job's max wait, cut a minute before its next scheduled run", () => {
	const now = new Date(2026, 11, 2, 10, 15, 5); // Wed 10:15, next run 14:15
	expect(retryDeadline({ ...job, retryMissed: 2 * H }, now)).toBe(now.getTime() + 2 * H);
	expect(retryDeadline({ ...job, retryMissed: 12 * H }, now)).toBe(new Date(2026, 11, 2, 14, 14).getTime());
	// one-shots have no next run: max wait only
	const once: Job = { ...job, schedule: { kind: "once", at: "2026-12-02T10:15:00" }, retryMissed: 12 * H };
	expect(retryDeadline(once, now)).toBe(now.getTime() + 12 * H);
});

test("retryNote", () => {
	expect(retryNote(1, 0, null)).toBeNull();
	expect(retryNote(1, 3 * H + 10 * 60_000, "Mac asleep")).toBe("waited 3h10 (Mac asleep)");
	expect(retryNote(2, 0, null)).toBe(`attempt 2/${MAX_ATTEMPTS}`);
});

// ---- runJob end to end, in a subprocess with its own store ----

const DRIVER = path.join(import.meta.dir, "fixtures", "retry-driver.ts");

type Drive = { result: Execution; ledger: Execution[]; locks: RunningExecution[][]; spawns: number };

// PI_BODY runs as the fake pi; $N is how many times pi has been started.
function drive(env: Record<string, string>): Drive {
	const dir = mkdtempSync(path.join(tmpdir(), "pcj-retry-"));
	const counter = path.join(dir, "spawns");
	const bin = path.join(dir, "fake-pi");
	writeFileSync(
		bin,
		`#!/bin/sh\nN=$(( $(cat ${counter} 2>/dev/null || echo 0) + 1 ))\necho $N > ${counter}\n${env.PI_BODY ?? "echo 'PI_JOB_STATUS: success'"}\n`,
	);
	chmodSync(bin, 0o755);
	const res = spawnSync(process.execPath, [DRIVER], {
		encoding: "utf8",
		env: { ...process.env, ...env, PI_CRON_JOBS_DIR: dir, DRIVER_PI_BIN: bin },
	});
	if (res.status !== 0) throw new Error(`driver failed: ${res.stderr}`);
	const out = JSON.parse(res.stdout.trim().split("\n").pop()!);
	const spawns = existsSync(counter) ? Number(readFileSync(counter, "utf8").trim()) : 0;
	return { ...out, spawns };
}

test("off: a dark wake is skipped at once, as before", () => {
	const d = drive({ DRIVER_WAKES: "dark,full" });
	expect(d.spawns).toBe(0);
	expect(d.ledger).toHaveLength(1);
	expect(d.result.status).toBe("skipped");
	expect(d.result.reason).toStartWith("dark wake");
});

test("dark wake: waits (lock shows waiting, not running), then runs on full wake", () => {
	const d = drive({ DRIVER_RETRY_MS: "10000", DRIVER_WAKES: "dark,dark,full" });
	expect(d.spawns).toBe(1);
	expect(d.ledger).toHaveLength(1); // no record for the wait itself
	expect(d.result.status).toBe("success");
	expect(d.result.retryNote).toStartWith("waited");
	expect(d.result.retryNote).toContain("Mac asleep");
	// while waiting, the lock held by the wrapper said so
	expect(d.locks[0]![0]!.waitingSince).toBeString();
	expect(d.locks[0]![0]!.jobId).toBe("drv");
});

test("offline after a full wake is waited out the same way", () => {
	const d = drive({ DRIVER_RETRY_MS: "10000", DRIVER_NETS: "off,off,on" });
	expect(d.spawns).toBe(1);
	expect(d.result.status).toBe("success");
	expect(d.result.retryNote).toContain("offline");
});

test("still asleep at the deadline: one missed (not failed) record, pi never started", () => {
	const d = drive({ DRIVER_RETRY_MS: "150", DRIVER_WAKES: "dark" });
	expect(d.spawns).toBe(0);
	expect(d.ledger).toHaveLength(1);
	expect(d.result.status).toBe("skipped");
	expect(d.result.reason).toStartWith("dark wake");
	expect(d.result.reason).toContain("gave up after waiting");
});

test("a run cut short by the network is run again", () => {
	const d = drive({
		DRIVER_RETRY_MS: "10000",
		PI_BODY: `if [ $N -lt 2 ]; then echo 'Connection error.' >&2; exit 1; fi; echo 'PI_JOB_STATUS: success'`,
	});
	expect(d.spawns).toBe(2);
	expect(d.ledger.map((e) => e.status)).toEqual(["skipped", "success"]);
	expect(d.ledger[0]!.reason).toStartWith("offline");
	expect(d.result.retryNote).toBe(`attempt 2/${MAX_ATTEMPTS}`);
	expect(d.ledger[1]!.executionId).not.toBe(d.ledger[0]!.executionId);
});

test(`at most ${MAX_ATTEMPTS} attempts`, () => {
	const d = drive({ DRIVER_RETRY_MS: "10000", PI_BODY: "echo 'Connection error.' >&2; exit 1" });
	expect(d.spawns).toBe(MAX_ATTEMPTS);
	expect(d.ledger).toHaveLength(MAX_ATTEMPTS);
	expect(d.result.status).toBe("skipped");
});

test("a real failure is not retried", () => {
	const d = drive({ DRIVER_RETRY_MS: "10000", PI_BODY: "echo 'PI_JOB_STATUS: failure - no room'" });
	expect(d.spawns).toBe(1);
	expect(d.result.status).toBe("failure");
	expect(d.result.retryNote).toBeUndefined();
});
