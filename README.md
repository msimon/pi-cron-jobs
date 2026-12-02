# pi-cron-jobs

Schedule **headless [pi](https://pi.dev) runs** — at a precise date or on a recurring
cron schedule — that fire from the OS even when no pi session is open. Then **list**
your jobs, see at a glance when one is **failing** (status bar) or left you something to **review**, and
**resume the conversation** any run produced.

Unlike in-session pi schedulers, jobs here run via the real OS scheduler (launchd),
so they survive reboot/sleep and don't need pi to already be running.

## How it works — 3 surfaces

| Surface | What it is | Responsibility |
|---|---|---|
| **launchd** | `~/Library/LaunchAgents/com.pi-cron-jobs.<id>.plist` | Scheduling only. Fires the wrapper on time, even with no pi open. |
| **wrapper CLI** (`pi-cron-jobs`) | a self-contained Bun binary | Runs `pi --print` headlessly, derives status, writes the ledger + logs. Also the terminal UI (`add`/`list`/`run`/…). |
| **pi extension** | loaded inside pi | `/jobs` list + drill-in, `session_start` notice, status-line widget, resume. |

They share state under `~/.pi/cron-jobs/`:

```
~/.pi/cron-jobs/
  jobs.json            # job definitions (source of truth)
  executions.jsonl     # append-only run ledger
  state.json           # extension "last seen" marker
  logs/<jobId>/<executionId>.log
  bin/pi-cron-jobs     # installed binary
```

### Conversation model

Each job has many **executions**; by default each execution gets its **own**
conversation (`threadMode: per-execution`), so threads stay clean — no context
bloat across runs. Every conversation is independently resumable. Opt into
`continuous` for a single growing thread.

### Failure detection (the status marker)

Exit codes alone are unreliable (a loaded extension can crash on teardown and a
task can "fail" while exiting 0). So the runner injects an instruction telling the
agent to end every run with:

```
PI_JOB_STATUS: success
# or
PI_JOB_STATUS: failure - <short reason>
```

That marker is the authoritative task status — it catches **soft failures** like
"no room available" that exit 0. Exit code/timeout are fallbacks for hard crashes.

### Notifications and the review inbox

Each job has a `notify` setting that decides when a run gets your attention:

| `--notify` | You hear about a run when… | Good for |
|---|---|---|
| `failure` (default for `--cron`) | it fails or times out | room booking, backups |
| `always` (default for `--at`) | it ran at all | one-shots |
| `review` | the agent says something needs you | email triage, standup extraction |

Failures never pop up. The status bar counts jobs whose latest run failed or timed out (`cron: 7 · 1 failing ⚠️`), and `/jobs` flags them with ⚠. Runs that did not happen because the Mac was asleep (DarkWake), slept mid-run or had no network are **missed**, not failing: they are only flagged in `/jobs`, where **Retry all** re-runs them (or let `--retry-missed` do it, below).

For `review` and `always` jobs the closing block the runner asks for grows two
optional lines before the status (for `always`, the review line is mandatory on
success). Job prompts and skills never spell this format out: a job prompt just
says, in plain words, what to tell you and what the follow-up is.

```
PI_JOB_REVIEW: 3 emails to answer (2026-11-10)
PI_JOB_ACTION: Open ~/.pi/email-review/2026-11-10/review.md in Plannotator per the email-review skill step 5.
PI_JOB_STATUS: success
```

A run with a review line becomes an item in the **To review** tab of `/jobs` and
in the status bar (`📥 3 emails to answer`, or `📥 2 to review`). Open pi windows
announce it within ~5s of the run finishing. The item stays until it is marked
done: from `/jobs`, or by the agent calling the `cron_review_done` tool once the
work is finished. `PI_JOB_ACTION` is optional; it is the prompt **Run action**
sends into your current session (with the item id the agent needs to close it).
Failures are never review items: they flag the job as failing instead.

### Prechecks: poll often, pay only when there is work

Starting pi costs a model call before the agent does anything (pi's system prompt and tool list, ~40k tokens, re-cached on every run more than a few minutes apart). A job that polls every 15 minutes and usually finds nothing pays that 50+ times a day. `--precheck` puts a shell command in front of pi that decides whether pi is needed:

| Precheck result | What happens |
|---|---|
| exit 0, no output | **idle**: pi is not started, nothing is added to the ledger |
| exit 0, output | pi runs; the output is appended to the prompt in a `<precheck-output>` block |
| non-zero exit, or killed after 2 min | a **failed** run with the last stderr line as the reason (so `notify` tells you) |

A crash exits non-zero, so a broken check is reported instead of going quietly idle. The command runs with `sh -c` in the job's `cwd`, with `PI_CRON_JOB_ID` set.

A precheck job treats a run it could not do as idle rather than skipped: a check the Mac slept through, one with no network, or one whose previous run is still in flight is simply caught by the next check. Idle checks leave no ledger entry, so `list` and `show` print the last check (`precheck: last <time> idle — nothing to do (0.4s)`), which is the proof the job is still firing. Every check is also kept in a capped history (`checks/<jobId>.jsonl`, about the last 2000): `pi-cron-jobs executions <jobId> --all` lists the idle checks between the runs, and in `/jobs` a precheck job's run list has a **Show idle checks** row that mixes them in. A **Retry** from `/jobs` on a precheck job runs the check too, and does nothing if it is idle.

```bash
pi-cron-jobs add --name slack-todos --cron "*/15 8-19 * * 1-5" \
  --precheck "python3 ~/.agents/skills/slack-todos/scripts/gate.py" \
  --prompt "File the Slack messages listed below as Marc — Todos rows (slack-todos skill)."
pi-cron-jobs set slack-todos --precheck ""   # remove it
```

### Missed runs: wait for the Mac instead of skipping

When the Mac is asleep at a job's time, launchd starts the wrapper on the next wake, which is usually a DarkWake: a ~45s background wake with the screen off. pi cannot finish there, so the run is skipped as `dark wake`. The same goes for a run with no network, or one cut short because the lid closed mid-run (`offline`, `slept during run`). Without more, the job waits for its next scheduled time or for you to retry it from `/jobs`.

`--retry-missed 6h` (opt-in, per job) makes the wrapper wait instead. pi is not started; the wrapper keeps the job's lock and checks every 30s whether the Mac is fully awake and online. While the Mac sleeps the process is frozen and costs nothing. Once you open the lid, pi starts within about 30s. A run cut short by sleep or a lost network is run again the same way, 3 attempts in all. A real failure (including an expired login) is never retried.

The wait ends at whichever comes first: the job's max wait (`6h`), or a minute before its next scheduled run, which launchd then starts as usual. A wait that runs out leaves one `dark wake … gave up after waiting 6h00` record, still a missed run, not a failure. While waiting, `/jobs` shows the job as `⏸ waiting for wake since 10:15` (not running, no `●`), and a run that waited or was retried carries a note: `⟳ waited 3h10 (Mac asleep)`, `⟳ attempt 2/3`.

```bash
pi-cron-jobs set email-triage --retry-missed 6h
pi-cron-jobs set email-triage --retry-missed off
```

It is ignored for precheck jobs: their next check catches up anyway. Shutdown is not covered: launchd only catches up on runs missed while asleep.

## Requirements

- macOS (launchd). Linux cron fallback is on the roadmap.
- [Bun](https://bun.sh) ≥ 1.3
- [pi](https://pi.dev) on your PATH, already logged into a provider
  (`pi` reads `~/.pi/agent/auth.json` — no API keys needed in the job env)

## Install

### Via `pi install` (recommended)

```bash
pi install git:github.com/msimon/pi-cron-jobs
```

This clones the repo, runs `npm install` (which triggers `postinstall` to build the binary and symlink it to `~/.local/bin/pi-cron-jobs`), and registers the extension automatically. Requires [bun](https://bun.sh) to be installed.

Make sure `~/.local/bin` is in your PATH:

```bash
export PATH="$HOME/.local/bin:$PATH"  # add to ~/.zshrc or ~/.bashrc
```

### Manual install

```bash
git clone https://github.com/msimon/pi-cron-jobs.git
cd pi-cron-jobs
bun install          # also builds the binary and installs it

# If you want to register the extension manually instead:
# add the path to extension/index.ts in ~/.pi/agent/settings.json
```

> Extensions run with full system permissions. Review the source before installing.

## Usage (CLI)

```bash
# recurring weekday 9am triage
pi-cron-jobs add --name "Morning triage" \
  --prompt "Check open GitHub issues, pick one, start a draft fix." \
  --cron "0 9 * * 1-5" --cwd ~/work/repo

# one-shot reminder at a precise time
pi-cron-jobs add --name "Renew cert" --prompt "Renew the TLS cert and verify." \
  --at 2026-07-01T09:00:00
# after it fires, a one-shot is unscheduled and marked done (kept in /jobs and
# `list` for 30 days, then pruned; its log and conversation are never deleted)

pi-cron-jobs list                 # all jobs + last status
pi-cron-jobs show <jobId>         # job detail + recent executions
pi-cron-jobs executions <jobId>   # full run history (--all: with idle prechecks)
pi-cron-jobs run <jobId>          # run now (also what launchd calls)
pi-cron-jobs resume               # open the cron-session picker
pi-cron-jobs resume <executionId> # print the command for one execution
pi-cron-jobs set <jobId> --notify review   # edit a job (any add option) + reschedule
pi-cron-jobs rm <jobId>           # unschedule + delete
pi-cron-jobs sync                 # reconcile launchd with jobs.json
pi-cron-jobs status               # launchd load state per job
```

### `add` options

| Flag | Meaning |
|---|---|
| `--name N` | display name (required) |
| `--prompt P` | the prompt pi runs (required) |
| `--cron "EXPR"` | 5-field cron (`m h dom mon dow`); or… |
| `--at ISO` | one-shot timestamp |
| `--tz TZ` | timezone for cron (informational) |
| `--cwd DIR` | working dir for the run (default: current) |
| `--model M` | model override |
| `--isolate` | run with `--no-extensions` |
| `--tools a,b` / `--exclude-tools a,b` | scope pi's tool surface |
| `--thread per-execution\|continuous` | conversation model (default per-execution) |
| `--timeout 10m` | per-run wall-clock timeout (default 10m) |
| `--max-runs N` | cap total executions |
| `--notify failure\|always\|review` | when a run gets your attention (see above) |
| `--precheck CMD` | shell gate run before pi; no output = skip pi (see above) |
| `--retry-missed 6h` | Mac asleep or offline: wait up to 6h (never past the next run) for a full wake, then run; rerun if cut short (see above). `off` on `set` |

Cron is expanded into launchd `StartCalendarInterval` entries (ranges, lists,
steps, `*/n` supported). `* * * * *` = every minute; `0 9 * * 1-5` = weekdays 9am.

## Usage (in pi)

- **`/jobs`** — tabs: **To review** (runs waiting for you; the default when
  there are any), **Scheduled** (recurring cron jobs; the default otherwise),
  **One-time** (every `--at` job, upcoming or done) and **All** (←/→ or Tab to
  switch). Pick a review item → **Run action in this session**, **Resume
  conversation**, **Mark review done** or **Retry now**. Pick a job → see its
  executions → pick one, then either
  **Resume conversation** (switches your pi session into that conversation),
  **Retry now** (re-runs the job in the background; you stay in the session you
  were in), or **Ignore this failure**. The first two ask for confirmation.
- **Ignore this failure** — only offered on a `failure`/`timeout` run. A failed
  run stays the job's newest execution until the next scheduled run, so it keeps
  the job flagged as failing indefinitely; ignoring it clears it from the status
  badge and the session-start notice without touching the append-only ledger.
  Useful when several jobs fail from one shared cause (no network on wake, say)
  and retrying one of them is enough. Ignored runs are listed as `· ignored` and
  can be un-ignored from the same menu; the action returns you to the execution
  list so a batch can be cleared in one pass.
- **`/jobs sync`** — reconcile launchd with `jobs.json`.
- **At session start** — a notice for failures since your last visit (*"⏰ 3
  scheduled runs since last visit — 1 failed (morning-triage). /jobs"*) and one
  for open review items. Quiet successful runs say nothing.
- **While pi is open** — each window announces new failures and review items
  within ~5s.
- **Status line** — badge `cron: 5 · 1 failing ⚠️`, plus `📥 …` while the
  review inbox is not empty.

## Development

```bash
bun test            # unit + integration tests
bun run typecheck   # tsc --noEmit
bun run build       # compile the binary
```

Runs on Bun; the extension is loaded as TypeScript directly by pi. The wrapper is
compiled to a standalone binary so launchd needs no interpreter on PATH.

## Limitations

- macOS-only for now (launchd); cron fallback planned.
- Soft-failure detection relies on the model emitting the status marker; weak
  models may occasionally omit it (recorded as success + warning).
- If both day-of-month and day-of-week are restricted in a cron expr, launchd uses
  AND where cron uses OR (a warning is printed).

## License

MIT
