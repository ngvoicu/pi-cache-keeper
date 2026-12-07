# Raw records: a working day, 2026-12-01

The records behind [A measured working day](../live-tests.md#a-measured-working-day). Times in the records are UTC; the section's are EET (UTC+2).

- `timeline.md`: the running total per arm at each point of the day, the first message after each break (cost and time to the first answer), and every idle-time event.
- `report.md`, `report.json`: every step of every arm, with its context, cost and running total.
- `versions.json`: the versions that ran.
- `A/`, `N/`, `K/`, `KP/`, one folder per arm:
  - `steps.jsonl`: each scripted message, its usage, cost and the answer (recall questions have `"recall": true`);
  - `main-recorder.jsonl`, `side-recorder.jsonl`: each request's cache fields as sent and OpenAI's usage as answered;
  - `settings.json`: Pi's settings (K's and KP's as they stood after 13:35 EET);
  - `cache-keeper.jsonl` (K, KP) or `cached-compaction.jsonl` (N): the extension's log, with compactions and refreshes;
  - `K/models.json`: the model data pi-cache-keeper wrote into Pi's `models.json` (the 922,000-token window).
- `k-compaction-1336-card.png`, `k-back-from-lunch-card.png`: crops of K's transcript.

`$GT_KEY` in the settings is the name of an environment variable; no key is in these files.

In the 8 recorder files (`{A,K,KP,N}/{main,side}-recorder.jsonl`), three non-secret identifier fields are scrubbed: `response_id` values are hashed to `sha12:<sha256[:12]>`, `provimux_account` is relabeled to `account-1`, and numeric `limit_headers` values are cleared (`{}`). `header_names` and all token and cost fields remain intact.
