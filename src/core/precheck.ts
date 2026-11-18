// A job's precheck: a shell command run before pi that decides whether pi is
// needed at all. Polling jobs (new email, new Slack reactions, a new meeting
// note) are usually idle, and a pi session costs a model call just to start.
//
// Contract:
//   exit 0, no output   -> idle: nothing to do, pi is not started
//   exit 0, output      -> run pi; the output is appended to the prompt
//   non-zero, or killed -> error: recorded as a failed run
//
// A crash must never read as "nothing to do": a Python traceback exits 1, which
// lands in the error branch, so a broken check gets reported instead of going
// quietly idle forever.

import { spawn } from "node:child_process";

export const PRECHECK_TIMEOUT_MS = 120_000;
const OUTPUT_KEEP = 64 * 1024; // passed to the prompt, so keep it bounded

export type PrecheckKind = "idle" | "run" | "error";

export interface PrecheckResult {
	kind: PrecheckKind;
	exitCode: number | null;
	timedOut: boolean;
	stdout: string;
	stderr: string;
	durationMs: number;
}

export function classifyPrecheck(exitCode: number | null, timedOut: boolean, stdout: string): PrecheckKind {
	if (timedOut || exitCode !== 0) return "error";
	return stdout.trim() ? "run" : "idle";
}

export function runPrecheck(
	command: string,
	cwd: string,
	env: Record<string, string>,
	timeoutMs = PRECHECK_TIMEOUT_MS,
): Promise<PrecheckResult> {
	return new Promise((resolve) => {
		const started = Date.now();
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const child = spawn("/bin/sh", ["-c", command], {
			cwd,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 5000).unref();
		}, timeoutMs);
		child.stdout.on("data", (c: Buffer) => {
			if (stdout.length < OUTPUT_KEEP) stdout += c.toString();
		});
		child.stderr.on("data", (c: Buffer) => {
			stderr += c.toString();
			if (stderr.length > OUTPUT_KEEP) stderr = stderr.slice(-OUTPUT_KEEP);
		});
		const done = (exitCode: number | null) => {
			clearTimeout(timer);
			resolve({
				kind: classifyPrecheck(exitCode, timedOut, stdout),
				exitCode,
				timedOut,
				stdout: stdout.slice(0, OUTPUT_KEEP),
				stderr,
				durationMs: Date.now() - started,
			});
		};
		child.on("error", (err) => {
			stderr += `\nspawn error: ${String(err)}`;
			done(127);
		});
		child.on("close", (code) => done(code));
	});
}

// One line for /jobs and the ledger: the last non-empty stderr line says why a
// check failed far more often than the first.
export function precheckErrorReason(r: PrecheckResult, timeoutMs = PRECHECK_TIMEOUT_MS): string {
	if (r.timedOut) return `precheck timed out after ${Math.round(timeoutMs / 1000)}s`;
	const last = r.stderr.trim().split("\n").filter(Boolean).pop()?.trim();
	return `precheck exited ${r.exitCode}${last ? ` — ${last.slice(0, 200)}` : ""}`;
}

// The precheck's output, appended to the job's prompt for the run it triggered.
export function promptWithPrecheck(prompt: string, output: string): string {
	return `${prompt}\n\n<precheck-output>\n${output.trim()}\n</precheck-output>`;
}
