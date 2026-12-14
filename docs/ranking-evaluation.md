# End-to-end ranking evaluation

The evaluator replays **homepage ranking on frozen candidate rows**, including title ordering, row selection,
watched/policy exclusions already applied during candidate preparation, repeat limits and final kids certification filtering.
It does not recreate historical provider retrieval, infer missing historical metadata, or measure causal lift.

## Automatic collection and reports

Each profile can contribute one immutable snapshot per 24 hours. Inputs are taken before any held-out outcomes:
candidate proposals and provider evidence, taste weights, policy eligibility, MiniLM support, the exact learned model
revision and its row scores. Later model updates cannot change these examples. Artwork, plot text and vectors are not duplicated.
Snapshots are compressed, capped at 64 MiB total and retained for seven days. Profile reset removes its snapshots/outcomes
and invalidates the aggregate report. Capture failures never interrupt playback or serving.

Only a new playback session that crosses **120 seconds of measured viewing** creates a held-out outcome.
Clicks, seeking, playback failures, Netflix imports, and synthetic “ignored” labels do not qualify.
The following 24h must finish before a snapshot is evaluated. Repeated episodes count once per profile/title across
the report. Watches outside the candidate pool are reported separately as candidate misses, not silently injected into the pool.

The worker refreshes the report hourly while idle. Admin → Diagnostics exposes progress and the last report.
`GET /api/recommender?export=ranking-report` (also mobile `/api/mobile/v1/recommender`) downloads the JSON report;
existing admin and parental guards apply. No report is a 409 collecting response, not a fabricated success.

## Three configurations

* **baseline**: production row/title ranking, without MiniLM support.
* **minilm**: the same candidate pool, exclusions and diversity rules, plus the production MiniLM support formula.
* **learned**: the baseline page re-ranked within eligible rows using probabilities frozen from the model at capture time.

Learned scoring uses the same reordering helper as serving; replay never reads today's model or trains it.
Baseline order must exactly reproduce the captured served page or the report cannot pass.

## Metrics and interpretation

Recall@20/50 and NDCG@10 use unique titles in round-robin row/column order, representing two-dimensional browsing.
This convention is reproducible, not a claim about how people actually scroll. Unwatched titles are **unlabelled**;
there is no fabricated AUC or engagement calibration. Also reported: per-profile/adult-kids results, candidate misses,
genre coverage, duplicate fraction, semantic coverage, replay time, capture-time learned scoring time and process RSS.
Replay cost excludes upstream calls and encoding; inference timings remain in existing Diagnostics measurements.

A MiniLM offline pass needs at least 20 distinct held-out profile/title pairs over five mature profile-days,
one encoder version, exact serving parity, at least 95% semantic coverage, a positive paired bootstrap 95% lower
bound for Recall@50 lift, and no regression in profiles with at least five held-out titles.
Small profiles remain explicitly unproven. The confidence interval resamples profile-day opportunities, not individual cards.
An offline pass is **not** a live experiment or automatic promotion. Learning-only configuration remains unchanged;
no report is written to `SEMANTIC_APPROVAL_FILE` automatically.

## Reproduce from a backup or exported fixture

```sh
npm run build
npm run recommendations:evaluate -- --database /path/to/backup.sqlite --output /path/to/new-report.json --as-of 2026-12-20T12:00:00Z
```

The CLI opens SQLite read-only, makes no external requests, and refuses to overwrite an output file.
For deterministic fixtures use `--input dataset.json` with `{ "snapshots": [...], "outcomes": [...] }`.
Each snapshot carries an integrity hash, pipeline version, timestamp and model version. Metrics and dataset hashes are
deterministic; process timings/RSS naturally vary. Keep the backend revision with the report for reproduction.

There are no valid historic full-ranking snapshots before this feature is deployed. Initial results must say collecting.
