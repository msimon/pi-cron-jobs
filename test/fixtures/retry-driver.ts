// Runs one runJob() for a retryMissed job in a separate process (own
// PI_CRON_JOBS_DIR, see run-driver.ts) with scripted wake and network states.
//
// env: PI_CRON_JOBS_DIR (required), DRIVER_PI_BIN,
//      DRIVER_WAKES=dark,dark,full  one per check; the last one repeats
//      DRIVER_NETS=off,on           one per network check; the last one repeats
//      DRIVER_RETRY_MS (unset = retryMissed off), DRIVER_POLL_MS
// Prints { result, ledger, locks } as JSON; `locks` holds what /jobs saw on
// each wake check after the first.

import * as store from "../../src/core/store";
import { runJob } from "../../src/core/run";
import type { RunningExecution } from "../../src/core/types";

const retry = process.env.DRIVER_RETRY_MS;
store.writeJobs([
	{
		id: "drv",
		name: "Driver",
		prompt: "x",
		schedule: { kind: "cron", expr: "0 9 * * *" },
		cwd: process.env.PI_CRON_JOBS_DIR!,
		threadMode: "per-execution",
		enabled: true,
		createdAt: "2026-01-01T00:00:00Z",
		timeoutMs: 30_000,
		...(retry ? { retryMissed: Number(retry) } : {}),
	},
]);

const script = (name: string, fallback: string) => {
	const steps = (process.env[name] ?? fallback).split(",");
	let i = 0;
	return () => steps[Math.min(i++, steps.length - 1)]!;
};
const nextWake = script("DRIVER_WAKES", "full");
const nextNet = script("DRIVER_NETS", "on");
const locks: RunningExecution[][] = [];
let checks = 0;

const result = await runJob("drv", {
	piBin: process.env.DRIVER_PI_BIN,
	wakePollMs: Number(process.env.DRIVER_POLL_MS ?? 20),
	wakeCheck: () => {
		if (checks++ > 0) locks.push(store.runningExecutions());
		const dark = nextWake() === "dark";
		return { darkWake: dark, detail: dark ? "capabilities 0x9, no graphics" : "full wake (capabilities 0xf)" };
	},
	networkCheck: async () => {
		const online = nextNet() === "on";
		return { online, detail: online ? "test reachable" : "api.example:443 unreachable for 90s" };
	},
});
console.log(JSON.stringify({ result, ledger: store.readExecutions(), locks }));
