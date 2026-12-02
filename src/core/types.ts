// Core data types for pi-cron-jobs.
// Written as "erasable" TypeScript (string unions, no enums) so Node can run it
// directly via type-stripping with no build step.

export type ScheduleCron = {
	kind: "cron";
	expr: string; // 5-field POSIX cron, e.g. "0 9 * * 1-5"
	tz?: string; // IANA tz, e.g. "Europe/Paris"
};

export type ScheduleOnce = {
	kind: "once";
	at: string; // ISO-8601 timestamp
};

export type Schedule = ScheduleCron | ScheduleOnce;

export type ThreadMode = "per-execution" | "continuous";

// When a run should get your attention:
//   failure — only when it fails (or is skipped by sleep / no network)
//   always  — every run that actually ran
//   review  — only when the agent asks for it with a PI_JOB_REVIEW line
// Default: "failure" for cron jobs, "always" for one-shots (see notifyPolicy).
export type NotifyPolicy = "failure" | "always" | "review";

export type ExecutionStatus =
	| "running"
	| "success"
	| "failure"
	| "timeout"
	| "skipped";

export interface Job {
	id: string; // stable slug; also seeds the session id
	name: string;
	prompt: string;
	schedule: Schedule;
	cwd: string; // where the headless run fires (drives AGENTS.md/context)
	model?: string | null; // optional model override
	threadMode: ThreadMode; // per-execution (default) | continuous
	isolate?: boolean; // true => --no-extensions
	tools?: string[] | null; // optional --tools allowlist
	excludeTools?: string[] | null; // optional --exclude-tools denylist
	flags?: string[] | null;       // extra CLI flags passed verbatim to the pi invocation (e.g. ["--loadout", "withBrowser"])
	enabled: boolean;
	createdAt: string;
	maxRuns?: number | null; // optional cap on total executions
	timeoutMs: number; // wall-clock per execution
	completedAt?: string | null; // one-shot jobs: when it fired; unscheduled, kept for /jobs, pruned after 30 days
	notify?: NotifyPolicy | null; // unset = default for the schedule kind
	// Shell command run before pi (sh -c, in cwd). Exit 0 with no output = nothing
	// to do: no pi session, no ledger entry. Exit 0 with output = run pi with that
	// output appended to the prompt. Non-zero exit or timeout = failure.
	precheck?: string | null;
	// Opt-in, in ms. A run that finds the Mac in a DarkWake (or offline) waits up
	// to this long for a full wake instead of being skipped, and a run cut short
	// by sleep or a lost network is run again (MAX_ATTEMPTS in all). Never past
	// the job's next scheduled run. Unset = skip as before. Ignored for precheck
	// jobs: their next check catches up anyway.
	retryMissed?: number | null;
}

export interface Execution {
	jobId: string;
	executionId: string;
	sessionId: string; // this execution's own conversation
	startedAt: string;
	endedAt?: string | null;
	exitCode?: number | null;
	status: ExecutionStatus;
	reason?: string | null; // marker reason on failure ("no room available")
	warning?: boolean; // marker=success but process exited non-zero
	logPath: string;
	// Set when the run wants your attention (PI_JOB_REVIEW, or every run of an
	// "always" job). Listed under /jobs → To review until marked done.
	review?: string | null;
	action?: string | null; // PI_JOB_ACTION: prompt sent by "Run action"
	// retryMissed: how this run came about ("waited 3h10 for a full wake",
	// "attempt 2/3"). Unset for a run that started on time.
	retryNote?: string | null;
}

// A run in flight. Lives in the job's lock file (not the ledger, which only
// gets a record when the run ends), so a crash leaves nothing behind but a
// stale lock, which runningExecutions() ignores once its pid is gone.
export interface RunningExecution {
	jobId: string;
	executionId: string;
	sessionId: string;
	logPath: string;
	startedAt: string;
	pid: number;
	// Set while a retryMissed wrapper waits for a full wake: it holds the lock
	// (so nothing starts a duplicate) but pi is not running yet.
	waitingSince?: string;
}

// One precheck, written on every check (idle ones too, which leave no ledger
// entry): checks/<jobId>.json holds the last one, so `list`/`show` can prove the
// job is firing, and checks/<jobId>.jsonl keeps a capped history of them.
export interface LastCheck {
	at: string;
	result: "idle" | "run" | "error";
	detail: string;
}

// A job's runs and idle checks in one time-ordered list (`executions --all`,
// /jobs "Show idle checks"). Checks that found work or failed are left out: each
// already has an execution in the ledger.
export type TimelineEntry =
	| { kind: "execution"; at: string; exec: Execution }
	| { kind: "check"; at: string; check: LastCheck };

// What runJob returns when the precheck found nothing to do. Not an Execution:
// it never reaches the ledger, so idle checks cannot flood /jobs.
export interface IdleCheck {
	jobId: string;
	status: "idle";
	checkedAt: string;
	detail: string;
}

export interface AppState {
	lastSeenTs?: string; // ISO of the most recent execution the extension has shown
	ignoredExecutionIds?: string[]; // executions acknowledged by hand; excluded from failure counts
	reviewDoneIds?: string[]; // review items marked done (by hand or cron_review_done)
}
