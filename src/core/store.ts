// On-disk store: jobs.json (source of truth) + executions.jsonl (append-only
// ledger) + state.json. Shared by the wrapper CLI and the pi extension.

import {
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	renameSync,
	existsSync,
	appendFileSync,
	openSync,
	closeSync,
	unlinkSync,
	statSync,
} from "node:fs";
import path from "node:path";
import * as paths from "./paths";
import type { AppState, Execution, Job, LastCheck, RunningExecution, TimelineEntry } from "./types";
import { expiredCompletedJobs } from "./jobs";

function ensureRoot(): void {
	mkdirSync(paths.root, { recursive: true });
}

function atomicWrite(file: string, data: string): void {
	mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, data);
	renameSync(tmp, file);
}

// ---- jobs ----

export function readJobs(): Job[] {
	if (!existsSync(paths.jobsFile)) return [];
	try {
		const parsed = JSON.parse(readFileSync(paths.jobsFile, "utf8"));
		return Array.isArray(parsed) ? (parsed as Job[]) : [];
	} catch {
		return [];
	}
}

export function writeJobs(jobs: Job[]): void {
	ensureRoot();
	atomicWrite(paths.jobsFile, `${JSON.stringify(jobs, null, 2)}\n`);
}

export function getJob(id: string): Job | undefined {
	return readJobs().find((j) => j.id === id);
}

export function upsertJob(job: Job): void {
	const jobs = readJobs();
	const i = jobs.findIndex((j) => j.id === job.id);
	if (i >= 0) jobs[i] = job;
	else jobs.push(job);
	writeJobs(jobs);
}

export function removeJob(id: string): boolean {
	const jobs = readJobs();
	const next = jobs.filter((j) => j.id !== id);
	if (next.length === jobs.length) return false;
	writeJobs(next);
	return true;
}

// Drop finished one-shots past the retention window. Their schedule was already
// removed when they fired; their ledger entries, logs and conversations stay.
export function pruneCompletedJobs(now: Date = new Date()): string[] {
	const jobs = readJobs();
	const expired = new Set(expiredCompletedJobs(jobs, now).map((j) => j.id));
	if (!expired.size) return [];
	writeJobs(jobs.filter((j) => !expired.has(j.id)));
	return [...expired];
}

// ---- executions ledger ----

export function appendExecution(exec: Execution): void {
	ensureRoot();
	appendFileSync(paths.executionsFile, `${JSON.stringify(exec)}\n`);
}

export function readExecutions(): Execution[] {
	if (!existsSync(paths.executionsFile)) return [];
	const out: Execution[] = [];
	for (const line of readFileSync(paths.executionsFile, "utf8").split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			out.push(JSON.parse(t) as Execution);
		} catch {
			// skip corrupt line
		}
	}
	return out;
}

export function executionsForJob(jobId: string): Execution[] {
	return readExecutions().filter((e) => e.jobId === jobId);
}

export function countExecutions(jobId: string): number {
	return executionsForJob(jobId).length;
}

// ---- precheck results ----
// checks/<jobId>.json is the last check, rewritten every time; checks/<jobId>.jsonl
// is the history, appended every time and cut back to the newest
// CHECK_HISTORY_KEEP once it grows past CHECK_HISTORY_MAX_BYTES (a 15-minute
// poller keeps about two months). Both stay out of state.json: the extension
// read-modify-writes that file, and a check every few minutes would race it and
// drop review/ignore marks.

const CHECK_HISTORY_KEEP = 2000;
const CHECK_HISTORY_MAX_BYTES = 512 * 1024;

export function writeLastCheck(jobId: string, check: LastCheck): void {
	atomicWrite(paths.checkFile(jobId), `${JSON.stringify(check)}\n`);
	appendCheckHistory(jobId, check);
}

export function readLastCheck(jobId: string): LastCheck | null {
	try {
		return JSON.parse(readFileSync(paths.checkFile(jobId), "utf8")) as LastCheck;
	} catch {
		return null;
	}
}

// Exported with its limits for tests; runs call it through writeLastCheck.
export function appendCheckHistory(
	jobId: string,
	check: LastCheck,
	limits = { maxBytes: CHECK_HISTORY_MAX_BYTES, keep: CHECK_HISTORY_KEEP },
): void {
	const file = paths.checkHistoryFile(jobId);
	mkdirSync(path.dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(check)}\n`);
	if (statSync(file).size <= limits.maxBytes) return;
	const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
	atomicWrite(file, `${lines.slice(-limits.keep).join("\n")}\n`);
}

// Oldest first, like the ledger.
export function readCheckHistory(jobId: string): LastCheck[] {
	const file = paths.checkHistoryFile(jobId);
	if (!existsSync(file)) return [];
	const out: LastCheck[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as LastCheck);
		} catch {
			// skip corrupt line
		}
	}
	return out;
}

// A job's executions and idle checks, oldest first. See TimelineEntry.
export function timelineForJob(jobId: string): TimelineEntry[] {
	const entries: TimelineEntry[] = [
		...executionsForJob(jobId).map((exec) => ({ kind: "execution" as const, at: exec.startedAt, exec })),
		...readCheckHistory(jobId)
			.filter((c) => c.result === "idle")
			.map((check) => ({ kind: "check" as const, at: check.at, check })),
	];
	// stable: ties keep the ledger-before-checks order
	return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ---- state ----

export function readState(): AppState {
	if (!existsSync(paths.stateFile)) return {};
	try {
		return JSON.parse(readFileSync(paths.stateFile, "utf8")) as AppState;
	} catch {
		return {};
	}
}

export function writeState(state: AppState): void {
	ensureRoot();
	atomicWrite(paths.stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

// ---- ignored executions ----
// A failed run stays the "last execution" of its job forever, so it keeps the
// job flagged as failing until the next scheduled run. Ignoring one clears it
// from the status badge and the session-start notice without touching the
// append-only ledger.

export function readIgnoredExecutions(): Set<string> {
	return new Set(readState().ignoredExecutionIds ?? []);
}

export function isExecutionIgnored(executionId: string): boolean {
	return readIgnoredExecutions().has(executionId);
}

export function setExecutionIgnored(executionId: string, ignored: boolean): void {
	const state = readState();
	const next = new Set(state.ignoredExecutionIds ?? []);
	if (ignored) next.add(executionId);
	else next.delete(executionId);
	// Drop ids whose execution is no longer in the ledger, so this list cannot
	// grow without bound as old runs age out.
	const live = new Set(readExecutions().map((e) => e.executionId));
	const pruned = [...next].filter((id) => live.has(id));
	writeState({ ...state, ignoredExecutionIds: pruned });
}

// ---- review inbox ----
// A run with a `review` line is an open item until marked done (from /jobs or by
// the agent through cron_review_done). Done ids live in state.json, like ignored
// ones, so the ledger stays append-only.

export function readReviewDone(): Set<string> {
	return new Set(readState().reviewDoneIds ?? []);
}

export function setReviewDone(executionId: string, done: boolean): void {
	const state = readState();
	const next = new Set(state.reviewDoneIds ?? []);
	if (done) next.add(executionId);
	else next.delete(executionId);
	const live = new Set(readExecutions().map((e) => e.executionId));
	writeState({ ...state, reviewDoneIds: [...next].filter((id) => live.has(id)) });
}

// Open review items, newest first. Items whose job is gone (a pruned one-shot)
// are dropped: there is nothing left to act on from /jobs.
export function openReviews(): Execution[] {
	const done = readReviewDone();
	const jobIds = new Set(readJobs().map((j) => j.id));
	return readExecutions()
		.filter((e) => e.review && !done.has(e.executionId) && jobIds.has(e.jobId))
		.reverse();
}

// ---- per-job lock (overlap policy = drop) ----
// Best-effort exclusive lock via O_EXCL lockfile. Returns a release fn, or null
// if a run for this job is already in progress. The file holds the run's
// details as JSON, so /jobs can show and watch the run while it is in flight.
// A lock left by a wrapper that died (killed while the Mac slept, crashed) is
// taken over instead of skipping every later run as "overlapping".

const LOCK_SUFFIX = ".lock";

// pid in a lock file, JSON or the old bare-number format; null if unreadable.
function lockPid(lockPath: string): number | null {
	try {
		const raw = readFileSync(lockPath, "utf8").trim();
		const parsed = JSON.parse(raw);
		const pid = typeof parsed === "number" ? parsed : parsed?.pid;
		return Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

export function acquireLock(
	jobId: string,
	run?: Omit<RunningExecution, "jobId" | "pid">,
): (() => void) | null {
	ensureRoot();
	const lockPath = path.join(paths.root, `${jobId}${LOCK_SUFFIX}`);
	const info = run ? JSON.stringify({ jobId, pid: process.pid, ...run }) : String(process.pid);
	const tryCreate = (): boolean => {
		try {
			const fd = openSync(lockPath, "wx"); // fails if exists
			writeFileSync(fd, info);
			closeSync(fd);
			return true;
		} catch {
			return false;
		}
	};
	if (!tryCreate()) {
		// Only a lock whose owner is known to be gone is broken. An unreadable one
		// (being written right now) is left alone.
		const pid = lockPid(lockPath);
		if (pid === null || pidAlive(pid)) return null;
		try {
			unlinkSync(lockPath);
		} catch {
			// someone else took it over first
		}
		if (!tryCreate()) return null;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			unlinkSync(lockPath);
		} catch {
			// already gone
		}
	};
}

// Give a lock taken without run details (a precheck in progress, which should
// not show as a run in /jobs) the details of the pi run that follows it.
export function describeLock(jobId: string, run: Omit<RunningExecution, "jobId" | "pid">): void {
	const lockPath = path.join(paths.root, `${jobId}${LOCK_SUFFIX}`);
	atomicWrite(lockPath, JSON.stringify({ jobId, pid: process.pid, ...run }));
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		// EPERM: it exists, it is just not ours to signal
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

// Runs in flight, oldest first: every lock file with run details whose wrapper
// is still alive. Old-style locks (a bare pid) and stale ones are left out.
export function runningExecutions(): RunningExecution[] {
	let files: string[];
	try {
		files = readdirSync(paths.root).filter((f) => f.endsWith(LOCK_SUFFIX));
	} catch {
		return [];
	}
	const out: RunningExecution[] = [];
	for (const f of files) {
		try {
			const run = JSON.parse(readFileSync(path.join(paths.root, f), "utf8")) as RunningExecution;
			if (run && typeof run === "object" && run.executionId && pidAlive(run.pid)) out.push(run);
		} catch {
			// not JSON (old format), or removed while reading
		}
	}
	return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
