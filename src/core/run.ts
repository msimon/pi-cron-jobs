// The execution core: fire one headless `pi --print` for a job, capture output,
// enforce a timeout, derive status from the marker (fallback: exit code), and
// append a record to the ledger. Used by the wrapper CLI (`run <jobId>`).

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, createWriteStream } from "node:fs";
import path from "node:path";
import * as store from "./store";
import * as paths from "./paths";
import { newExecutionId, sessionIdFor } from "./ids";
import { closingInstruction, parseMarker, parseReview } from "./marker";
import { notifyPolicy } from "./jobs";
import type { Execution, ExecutionStatus, IdleCheck, Job } from "./types";
import { PRECHECK_TIMEOUT_MS, precheckErrorReason, promptWithPrecheck, runPrecheck } from "./precheck";
import { DARK_WAKE_REASON_PREFIX, detectWakeState, type WakeState } from "./darkwake";
import { waitForNetwork, type NetState } from "./network";
import { OFFLINE_REASON_PREFIX, SLEPT_REASON_PREFIX, classifyStderr, interruptKind } from "./outcome";
import { nextCronRun } from "../scheduler/cron";
import { AwakeClock, TICK_MS, fmtDuration } from "./sleep";

export interface RunOptions {
	piBin?: string; // path to the pi executable (default: env PI_BIN or "pi")
	now?: Date;
	// Injectable for tests; default to the real macOS / network probes.
	wakeCheck?: () => WakeState;
	networkCheck?: () => Promise<NetState>;
	precheckTimeoutMs?: number;
	wakePollMs?: number; // retryMissed: how often to re-check (default WAKE_POLL_MS)
}

interface SpawnResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	stdout: string;
	stderr: string; // tail only, see STDERR_KEEP
	sleptMs: number; // time the Mac spent asleep during the run
}

// Enough to classify the failure (network/auth errors print early and short).
const STDERR_KEEP = 64 * 1024;

function fmtLocal(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function buildPiArgs(job: Job, sessionId: string, now = new Date(), precheckOutput?: string): string[] {
	const args = [
		"--print",
		"--session-dir",
		paths.sessionsDir,
		"--session-id",
		sessionId,
		"--name",
		`${job.name} · ${fmtLocal(now)}`,
		"--append-system-prompt",
		closingInstruction(notifyPolicy(job)),
	];
	if (job.model) args.push("--model", job.model);
	if (job.isolate) args.push("--no-extensions");
	if (job.tools && job.tools.length) args.push("--tools", job.tools.join(","));
	if (job.excludeTools && job.excludeTools.length)
		args.push("--exclude-tools", job.excludeTools.join(","));
	if (job.flags && job.flags.length) args.push(...job.flags);
	args.push(precheckOutput ? promptWithPrecheck(job.prompt, precheckOutput) : job.prompt);
	return args;
}

// `pi --print` only flushes stdout when the turn completes, so a run that wedges
// mid-turn is killed having written nothing but the header -- 33 of 34 timeouts
// in the ledger are blank. These heartbeat lines are cheap and make the
// difference between "never started", "started and went quiet", and "still
// talking when we killed it" readable after the fact.
const HEARTBEAT_MS = 60_000;

function spawnPi(
	piBin: string,
	args: string[],
	cwd: string,
	logPath: string,
	timeoutMs: number,
	notes: Array<[string, string]>,
): Promise<SpawnResult> {
	return new Promise((resolve) => {
		const log = createWriteStream(logPath, { flags: "a" });
		const startedAt = Date.now();
		const stamp = () => `+${Math.round((Date.now() - startedAt) / 1000)}s`;
		const idleSecs = () => Math.round((Date.now() - lastOutputAt) / 1000);

		log.write(`# pi-cron-jobs execution\n# ${new Date().toISOString()}\n`);
		const noteLines = notes.map(([k, v]) => `# ${k}: ${v}\n`).join("");
		log.write(`# cwd: ${cwd}\n${noteLines}# cmd: ${piBin} ${args.map(shellQuote).join(" ")}\n\n`);

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let lastOutputAt = Date.now();

		const child = spawn(piBin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

		// One short ticker drives the heartbeat, sleep detection and the timeout.
		// The timeout counts awake time only: a run the Mac slept through is not
		// killed the instant it wakes up (see sleep.ts).
		const clock = new AwakeClock(startedAt);
		let lastHeartbeat = startedAt;
		const ticker = setInterval(() => {
			const now = Date.now();
			const nap = clock.tick(now);
			if (nap > 0) {
				log.write(
					`# ${stamp()} woke up after ~${fmtDuration(nap)} asleep ` +
						`(awake ${fmtDuration(clock.awakeMs(now))} of ${fmtDuration(timeoutMs)})\n`,
				);
			}
			if (now - lastHeartbeat >= HEARTBEAT_MS) {
				lastHeartbeat = now;
				log.write(
					`# ${stamp()} alive pid=${child.pid ?? "?"} stdout=${stdoutBytes}B ` +
						`stderr=${stderrBytes}B idle=${idleSecs()}s\n`,
				);
			}
			if (!timedOut && clock.awakeMs(now) >= timeoutMs) {
				timedOut = true;
				log.write(
					`\n# ${stamp()} TIMEOUT after ${timeoutMs}ms awake — sending SIGTERM ` +
						`(stdout=${stdoutBytes}B stderr=${stderrBytes}B, last output ${idleSecs()}s ago)\n`,
				);
				child.kill("SIGTERM");
				setTimeout(() => child.kill("SIGKILL"), 5000).unref();
			}
		}, Math.min(TICK_MS, timeoutMs));
		ticker.unref?.();

		const stopTimers = () => clearInterval(ticker);

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			stdoutBytes += chunk.length;
			lastOutputAt = Date.now();
			log.write(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
			if (stderr.length > STDERR_KEEP) stderr = stderr.slice(-STDERR_KEEP);
			stderrBytes += chunk.length;
			lastOutputAt = Date.now();
			log.write(chunk);
		});

		child.on("error", (err) => {
			stopTimers();
			log.write(`\n# ${stamp()} spawn error: ${String(err)}\n`);
			log.end();
			resolve({ exitCode: 127, signal: null, timedOut, stdout, stderr, sleptMs: clock.slept });
		});

		child.on("close", (code, signal) => {
			stopTimers();
			log.write(
				`\n# ${stamp()} exit code: ${code} signal: ${signal ?? "none"} ` +
					`stdout=${stdoutBytes}B stderr=${stderrBytes}B\n`,
			);
			log.end();
			resolve({ exitCode: code, signal, timedOut, stdout, stderr, sleptMs: clock.slept });
		});
	});
}

function shellQuote(s: string): string {
	return /[^\w@%+=:,./-]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s;
}

function finalize(
	job: Job,
	executionId: string,
	sessionId: string,
	logPath: string,
	startedAt: Date,
	fields: {
		status: ExecutionStatus;
		reason?: string | null;
		exitCode?: number | null;
		warning?: boolean;
		review?: string | null;
		action?: string | null;
		retryNote?: string | null;
	},
): Execution {
	const exec: Execution = {
		jobId: job.id,
		executionId,
		sessionId,
		startedAt: startedAt.toISOString(),
		endedAt: new Date().toISOString(),
		exitCode: fields.exitCode ?? null,
		status: fields.status,
		reason: fields.reason ?? null,
		warning: fields.warning ?? false,
		logPath,
		...(fields.review ? { review: fields.review, action: fields.action ?? null } : {}),
		...(fields.retryNote ? { retryNote: fields.retryNote } : {}),
	};
	store.appendExecution(exec);
	return exec;
}

export async function runJob(
	jobId: string,
	opts: RunOptions = {},
): Promise<Execution | IdleCheck> {
	const job = store.getJob(jobId);
	if (!job) throw new Error(`No such job: ${jobId}`);

	const now = opts.now ?? new Date();
	const executionId = newExecutionId(now);
	const sessionId = sessionIdFor(job, executionId);
	const logPath = paths.logFile(job.id, executionId);

	if (!job.enabled) {
		return finalize(job, executionId, sessionId, logPath, now, {
			status: "skipped",
			reason: "job disabled",
		});
	}
	if (job.maxRuns != null && store.countExecutions(job.id) >= job.maxRuns) {
		return finalize(job, executionId, sessionId, logPath, now, {
			status: "skipped",
			reason: `maxRuns (${job.maxRuns}) reached`,
		});
	}

	// retryMissed: wait for a full wake instead of skipping (see runWithRetry).
	const deadline = retryDeadline(job, now);
	if (deadline !== null) return runWithRetry(job, opts, now, deadline);

	// A precheck job polls: a missed check is caught by the next one, so a check
	// the Mac slept through or ran offline is idle, not a skip in the ledger.
	// Without this a 15-minute poller fills /jobs with "Mac was asleep" notices.
	const idle = (detail: string): IdleCheck => {
		const checkedAt = new Date().toISOString();
		store.writeLastCheck(job.id, { at: checkedAt, result: "idle", detail });
		return { jobId: job.id, status: "idle", checkedAt, detail };
	};

	// A job launched inside a DarkWake maintenance window cannot finish: macOS
	// returns to sleep ~45s later and the wall-clock timeout kills it. Record it
	// as skipped rather than burning the slot and reporting a false failure.
	const wake = (opts.wakeCheck ?? detectWakeState)();
	if (wake.darkWake) {
		if (job.precheck) return idle(`${DARK_WAKE_REASON_PREFIX} — ${wake.detail}`);
		return finalize(job, executionId, sessionId, logPath, now, {
			status: "skipped",
			reason: `${DARK_WAKE_REASON_PREFIX} — ${wake.detail}`,
		});
	}

	// Right after a wake the network is often not back yet; pi would die on its
	// first request. Wait for it, and skip (not fail) if it never comes.
	const netState = await (opts.networkCheck ?? (() => waitForNetwork()))();
	if (!netState.online) {
		if (job.precheck) return idle(`${OFFLINE_REASON_PREFIX} — ${netState.detail}`);
		return finalize(job, executionId, sessionId, logPath, now, {
			status: "skipped",
			reason: `${OFFLINE_REASON_PREFIX} — ${netState.detail}`,
		});
	}

	// overlap policy = drop. A precheck job takes the lock without run details
	// first, so a check in progress does not show in /jobs as a run; the details
	// are added only once the check says pi is needed.
	const runInfo = { executionId, sessionId, logPath, startedAt: now.toISOString() };
	const release = store.acquireLock(job.id, job.precheck ? undefined : runInfo);
	if (!release) {
		// The run in flight already covers whatever this check would find.
		if (job.precheck) return idle("previous run still in progress");
		return finalize(job, executionId, sessionId, logPath, now, {
			status: "skipped",
			reason: "overlapping execution still running",
		});
	}

	try {
		let precheckOutput: string | undefined;
		if (job.precheck) {
			const gate = await gateOnPrecheck(job, job.precheck, logPath, opts.precheckTimeoutMs);
			if (gate.kind === "idle") return idle(gate.detail);
			if (gate.kind === "error") {
				return finalize(job, executionId, sessionId, logPath, now, {
					status: "failure",
					reason: gate.detail,
					exitCode: gate.exitCode,
				});
			}
			store.describeLock(job.id, runInfo);
			precheckOutput = gate.output;
		}

		return await runPi(job, { executionId, sessionId, logPath, startedAt: now }, opts, [
			["wake", wake.detail],
			["network", netState.detail],
		], precheckOutput);
	} finally {
		release();
	}
}

// One execution's identity: its ledger id, conversation and log.
interface RunIds {
	executionId: string;
	sessionId: string;
	logPath: string;
	startedAt: Date;
}

function newRunIds(job: Job, at: Date): RunIds {
	const executionId = newExecutionId(at);
	return {
		executionId,
		sessionId: sessionIdFor(job, executionId),
		logPath: paths.logFile(job.id, executionId),
		startedAt: at,
	};
}

function lockInfo(run: RunIds, waitingSince?: string) {
	return {
		executionId: run.executionId,
		sessionId: run.sessionId,
		logPath: run.logPath,
		startedAt: run.startedAt.toISOString(),
		...(waitingSince ? { waitingSince } : {}),
	};
}

// Spawn pi for one execution and append its result to the ledger.
async function runPi(
	job: Job,
	run: RunIds,
	opts: RunOptions,
	notes: Array<[string, string]>,
	precheckOutput?: string,
	retryNote?: string | null,
): Promise<Execution> {
	mkdirSync(path.dirname(run.logPath), { recursive: true });
	const piBin = opts.piBin ?? process.env.PI_BIN ?? "pi";
	const args = buildPiArgs(job, run.sessionId, run.startedAt, precheckOutput);
	const result = await spawnPi(piBin, args, job.cwd, run.logPath, job.timeoutMs, notes);
	const outcome = deriveOutcome(result, job.timeoutMs);
	return finalize(job, run.executionId, run.sessionId, run.logPath, run.startedAt, {
		...outcome,
		...deriveReview(job, outcome, result.stdout),
		exitCode: result.exitCode,
		retryNote,
	});
}

// ---- retryMissed ----
// A job with retryMissed does not skip a run the machine could not do. The
// wrapper keeps the job's lock (so nothing starts a duplicate), checks every
// WAKE_POLL_MS for a full wake and the network, then runs pi. While the Mac
// sleeps the process is frozen and costs nothing; each DarkWake gives it one
// check. A run cut short by sleep or a lost network is run again the same way,
// up to MAX_ATTEMPTS in all, until the deadline.

export const MAX_ATTEMPTS = 3;
export const WAKE_POLL_MS = 30_000;
// launchd does not start a job whose previous run is still alive, so stop
// waiting a little before the next scheduled run and leave that one to it.
const NEXT_RUN_MARGIN_MS = 60_000;

// When a retryMissed job gives up: its own max wait, and never past its next
// scheduled run. null = the job does not retry (unset, or a precheck job,
// whose next check catches up anyway).
export function retryDeadline(job: Job, now: Date): number | null {
	if (!job.retryMissed || job.retryMissed <= 0 || job.precheck) return null;
	let deadline = now.getTime() + job.retryMissed;
	if (job.schedule.kind === "cron") {
		const next = nextCronRun(job.schedule.expr, now);
		if (next) deadline = Math.min(deadline, next.getTime() - NEXT_RUN_MARGIN_MS);
	}
	return deadline;
}

async function runWithRetry(job: Job, opts: RunOptions, now: Date, deadline: number): Promise<Execution> {
	const launch = newRunIds(job, now);
	const release = store.acquireLock(job.id, lockInfo(launch));
	if (!release) {
		return finalize(job, launch.executionId, launch.sessionId, launch.logPath, now, {
			status: "skipped",
			reason: "overlapping execution still running",
		});
	}
	const pollMs = opts.wakePollMs ?? WAKE_POLL_MS;
	let last: Execution | null = null;
	try {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			const ready = await waitUntilReady(job, launch, deadline, pollMs, opts);
			if (!ready.ok) {
				// An attempt that was cut short already stands for this run in the ledger.
				if (last) return last;
				return finalize(job, launch.executionId, launch.sessionId, launch.logPath, now, {
					status: "skipped",
					reason: ready.reason,
				});
			}
			// A run that waited is dated when pi starts, not when launchd fired.
			const run = attempt === 1 && !ready.waitedMs ? launch : newRunIds(job, new Date());
			store.describeLock(job.id, lockInfo(run));
			const note = retryNote(attempt, ready.waitedMs, ready.blocker);
			const notes: Array<[string, string]> = [
				["wake", ready.wake.detail],
				["network", ready.net.detail],
			];
			if (note) notes.push(["retry", note]);
			last = await runPi(job, run, opts, notes, undefined, note);
			if (interruptKind(last) === null) return last;
		}
		return last!;
	} finally {
		release();
	}
}

export function retryNote(attempt: number, waitedMs: number, blocker: string | null): string | null {
	const parts: string[] = [];
	if (attempt > 1) parts.push(`attempt ${attempt}/${MAX_ATTEMPTS}`);
	if (waitedMs > 0) parts.push(`waited ${fmtDuration(waitedMs)}${blocker ? ` (${blocker})` : ""}`);
	return parts.length ? parts.join(", ") : null;
}

type Ready =
	| { ok: true; wake: WakeState; net: NetState; waitedMs: number; blocker: string | null }
	| { ok: false; reason: string };

// Check now, then every pollMs until the Mac is fully awake and online, or the
// deadline passes. The give-up reason keeps the dark wake / offline prefix, so
// the run still shows as missed (not failed) in /jobs.
async function waitUntilReady(
	job: Job,
	run: RunIds,
	deadline: number,
	pollMs: number,
	opts: RunOptions,
): Promise<Ready> {
	const wakeCheck = opts.wakeCheck ?? detectWakeState;
	const networkCheck = opts.networkCheck ?? (() => waitForNetwork());
	const start = Date.now();
	let waitingSince: string | null = null;
	let blocker: string | null = null;
	for (;;) {
		const wake = wakeCheck();
		let why: string;
		if (wake.darkWake) {
			why = `${DARK_WAKE_REASON_PREFIX} — ${wake.detail}`;
			blocker ??= "Mac asleep";
		} else {
			const net = await networkCheck();
			if (net.online) {
				const waitedMs = waitingSince ? Date.now() - start : 0;
				return { ok: true, wake, net, waitedMs, blocker: waitingSince ? blocker : null };
			}
			why = `${OFFLINE_REASON_PREFIX} — ${net.detail}`;
			blocker ??= "offline";
		}
		const left = deadline - Date.now();
		if (left <= 0) {
			const waited = waitingSince ? ` after waiting ${fmtDuration(Date.now() - start)}` : "";
			return { ok: false, reason: `${why}; gave up${waited} (retry window over)` };
		}
		if (!waitingSince) {
			waitingSince = new Date().toISOString();
			store.describeLock(job.id, lockInfo(run, waitingSince));
		}
		await new Promise((r) => setTimeout(r, Math.min(pollMs, left)));
	}
}

type Gate =
	| { kind: "idle"; detail: string }
	| { kind: "error"; detail: string; exitCode: number | null }
	| { kind: "run"; output: string };

// Run the job's precheck and record what it found. Idle checks leave no log
// file; an error or a run starts the execution's log with the check's details.
async function gateOnPrecheck(job: Job, command: string, logPath: string, timeoutMs = PRECHECK_TIMEOUT_MS): Promise<Gate> {
	const check = await runPrecheck(command, job.cwd, { PI_CRON_JOB_ID: job.id }, timeoutMs);
	const secs = `${(check.durationMs / 1000).toFixed(1)}s`;
	if (check.kind === "idle") return { kind: "idle", detail: `nothing to do (${secs})` };

	mkdirSync(path.dirname(logPath), { recursive: true });
	const header =
		`# pi-cron-jobs precheck\n# ${new Date().toISOString()}\n# cwd: ${job.cwd}\n` +
		`# cmd: ${command}\n# exit ${check.exitCode}${check.timedOut ? " (timed out)" : ""} in ${secs}\n`;
	const at = new Date().toISOString();
	if (check.kind === "error") {
		const detail = precheckErrorReason(check, timeoutMs);
		appendFileSync(logPath, `${header}\n## stdout\n${check.stdout}\n## stderr\n${check.stderr}\n`);
		store.writeLastCheck(job.id, { at, result: "error", detail });
		return { kind: "error", detail, exitCode: check.exitCode };
	}
	// The output reaches the log through the prompt in pi's `# cmd:` line.
	appendFileSync(logPath, `${header}# output appended to the prompt\n\n`);
	store.writeLastCheck(job.id, { at, result: "run", detail: `work found (${secs})` });
	return { kind: "run", output: check.stdout };
}

export interface Outcome {
	status: ExecutionStatus;
	reason: string | null;
	warning: boolean;
}

// Whether a finished run goes to the review inbox, per the job's notify setting.
// Failures are not review items: they already flag the job as failing.
export function deriveReview(
	job: Job,
	outcome: Outcome,
	stdout: string,
): { review: string | null; action: string | null } {
	const policy = notifyPolicy(job);
	if (policy === "failure" || outcome.status !== "success") return { review: null, action: null };
	const parsed = parseReview(stdout);
	if (parsed.review) return parsed;
	if (policy === "always") return { review: "ran — success", action: null };
	return { review: null, action: null };
}

// Status of a finished pi process. Pure, so the precedence is testable:
// marker > broken login > slept mid-run > lost network > plain failure.
export function deriveOutcome(
	result: Pick<SpawnResult, "exitCode" | "timedOut" | "stdout" | "stderr" | "sleptMs">,
	timeoutMs: number,
): Outcome {
	const marker = parseMarker(result.stdout);
	const slept = result.sleptMs > 0 ? `${SLEPT_REASON_PREFIX} — ~${fmtDuration(result.sleptMs)} asleep` : null;

	if (result.timedOut) {
		// A run that slept and then sat silent for the whole awake budget almost
		// always lost its connection while asleep.
		if (slept) return { status: "skipped", reason: `${slept}, then timed out`, warning: false };
		return { status: "timeout", reason: `exceeded timeout of ${timeoutMs}ms`, warning: false };
	}
	if (marker) {
		return {
			status: marker.status === "success" ? "success" : "failure",
			reason: marker.reason,
			warning: marker.status === "success" && result.exitCode !== 0,
		};
	}
	if (result.exitCode === 0) {
		// clean exit but agent never emitted a marker
		return { status: "success", reason: "no status marker emitted", warning: true };
	}

	// No marker: pi died before the agent finished. A broken login is a real
	// failure; losing the machine or the network is not the job's fault.
	const cls = classifyStderr(result.stderr);
	if (cls?.kind === "auth") return { status: "failure", reason: cls.detail, warning: false };
	const exited = `exited ${result.exitCode}`;
	if (slept) {
		const why = cls ? `; ${cls.detail}` : "";
		return { status: "skipped", reason: `${slept}${why} (${exited})`, warning: false };
	}
	if (cls?.kind === "offline") {
		return { status: "skipped", reason: `${OFFLINE_REASON_PREFIX} — ${cls.detail} (${exited})`, warning: false };
	}
	return { status: "failure", reason: `${exited} with no status marker`, warning: false };
}
