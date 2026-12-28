Recommendation worker (step 1)
==============================

Build with `npm run build`. The existing API can still build feeds inline for local development and older deployments.

To run recommendation generation outside the API:

1. Set the same absolute DATA_DIR in both services. Both require write access to the existing database and data directory. Keep the worker on the same host/local filesystem.
2. Install the example systemd service after adapting WorkingDirectory, EnvironmentFile, ExecStart and the service user/group to match the API deployment. The example resource limits are starting limits, not measured capacity recommendations.
3. Start the worker, then set RECOMMENDATION_WORKER=external for the API and restart it. No public worker port is needed. Roll back by removing that API setting.

The worker stores only profile identifiers and the language/user-agent context, never authentication cookies or bearer tokens. The authenticated API remains responsible for profile access and parental response filtering.

Jobs have renewable leases and fenced completion. Worker crashes retry expired jobs, up to three attempts. Completed snapshots last 24 hours; orphaned cursors recover on clients without replacing visible rows. Pending inline builds do not survive a process restart. External jobs survive, but clients may need a fresh cursor if the API restarted before the snapshot was published.

Completed jobs and snapshots are cleaned when new work is processed. Delivered recommendation rows remain fixed. Utility-only requests refresh Continue Watching without starting a recommendation job.

This change is not deployed automatically. iOS is excluded from the implementation scope.

Shadow learning corrections (schema 3)
--------------------------------------

The recommender is system-wide: Home/category feeds and related-title suggestions use the same scoring boundary; auto-request candidates are recorded for comparison only. All configured accounts/profiles are scheduled for initial historical training. Cold profiles inherit an adult or kids prior; no name is special. Changed historical sets can be replayed at most weekly, while attributed live outcomes train continuously.

Keep `RECOMMENDER_ALLOW_PROMOTION` unset. This forces learning-only mode and rejects blended/live stage changes. Predictions do not change browsing or automatic requests. Enabling the environment flag alone still does not bypass per-profile evidence gates. Those gates indicate eligibility for a controlled trial, not proof that the model improves outcomes.

Schema-2 model artifacts are quarantined in `recommender_legacy_models` when encountered. Their replay examples are discarded and their metrics excluded. The 13,882-parameter architecture is unchanged; training uses corrected schema-3 features. Historical positives use strictly earlier observed history, unknown context features are masked, and unobserved catalogue titles are only weak pairwise comparisons, never explicit dislikes. Historical provider rankings are not fabricated. Provider-feature dropout simulates missing optional enrichment. Training does not necessarily update every parameter on every batch.

The API appends observations; gradient updates and warm-start jobs run in the worker. Feed-specific snapshots preserve model/version/features and embeddings. Existing clients without a valid server exposure ID keep working but their unattributable events do not train v2. Install the Android exposure-preservation fix to resume accurate Android attribution. Raw observation logs are immutable; `recommender_events` is a mutable outcome projection. JSONL export contains raw observations, with event timestamps for chronological evaluation. Checkpoints include Adam state. Model writes use revision checks; partial or stale publication rolls back. A shared training lease recovers after ten minutes if a worker dies. Failed jobs retry three times and are visible in diagnostics; manual requeue remains available.

Ranking metrics compare the same observed candidates within a feed row. NDCG is normalised against that group's ideal ranking. Paired bootstrap intervals resample whole groups. The production heuristic supplies ranks, not engagement probabilities, so it has no Brier comparison. Shadow AUC/NDCG are observational and remain subject to exposure/position bias. Do not treat missing clicks as confident dislikes or auto-request decisions as engagement labels. Small encoder holdouts are content-only comparisons, not full-ranker accuracy.

Only finite, exact-size embeddings for the pinned MiniLM revision and matching metadata fingerprint are loaded. Changed text/model versions are re-encoded by normal background ingestion. The built-in hashed-text encoder is fixed (not a trained replacement for MiniLM); it stores no duplicate vectors in `recommendation_embeddings`. Exposure/replay context is retained separately for reproducibility. Processed raw logs are bounded at 50,000 events; unobserved snapshots are bounded at 20,000; replay contexts are pruned with their examples. Retention can therefore shorten evaluation history under heavy multi-profile traffic.

Kids retrieval and training candidates require a current verified certification meeting that profile's ceiling. Genres never establish age suitability. Certification requests use the shared TMDB budget and are prepared in bounded batches. Unknown/expired classifications fail closed.

Separate incomplete storage telemetry
-------------------------------------

Auto-request admission now requires physical headroom for the separate incomplete filesystem. Configure either:

* `HOMESTREAM_INCOMPLETE_VOLUME_PATH`: an actual mount of that filesystem visible to this process (never the NAS download destination); or
* `HOMESTREAM_INCOMPLETE_TELEMETRY_FILE`: an atomically replaced, service-readable JSON report from a trusted host collector, refreshed at least every 60 seconds:

  `{"observedAt": 1797200000000, "freeBytes": 160000000000, "totalBytes": 200000000000, "thinPoolFreeBytes": 150000000000}`

The remote telemetry path is preferred for CT109's LVM-thin storage because it can include underlying pool capacity. Filesystem `statfs` alone cannot observe shared thin-pool exhaustion. If telemetry is missing/stale/invalid, auto-request admission pauses; manual playback and requests are unaffected.

Pending requests reserve 10 GiB per movie or 20 GiB per season before Arr is called. Pinned media counts toward capacity. Unconfirmed Arr calls retain a reservation rather than retrying blindly; inspect `pendingReservations` in the admin API before reconciling these with Arr. Reservations can conservatively double-count already visible qBittorrent downloads until import completes. Completed imports use measured size. A 40 GiB pool is an admission/rotation budget, not a guarantee of release size: Arr quality/release-size restrictions are needed to impose a hard bound on individual grabs. Unexpected oversized imports are handled by auto-managed cleanup; user-owned or pinned content is protected.

Auto-request cycles have a renewable process-shared lease. Pre-existing Radarr entries are never adopted, and titles manually requested after automatic acquisition are protected from cleanup. The local test suite does not establish live thin-pool telemetry or physical device behaviour; validate those before deployment.

Install `incomplete-telemetry.py` as `/usr/local/sbin/homestream-incomplete-telemetry` on the Proxmox host, adapt the accompanying systemd unit's CT IDs/pool name, and enable `incomplete-telemetry.timer`. It publishes every 20 seconds, writes a root-owned/group-readable file atomically in CT110, and sets usable pool headroom to zero at 80% metadata utilisation. The app never needs host credentials. Collector failures let the prior report expire, pausing automatic admission. Test the helper with `python3 -m unittest discover -s deploy/recommendations -p 'test_*.py'`.

Whole-Proxmox-node host guard & optional local LLM critic
---------------------------------------------------------

To prevent background ML or local LLM bursts from contending with builds or other LXCs on the Proxmox host:

1. Install `host-telemetry.py` as `/usr/local/sbin/homestream-host-telemetry` on the Proxmox host, adapt `host-telemetry.service`'s `--app-ct`, and enable `host-telemetry.timer`. It pushes `/run/homestream/host-telemetry.json` atomically every 15 seconds using `/proc/stat`, `/proc/loadavg`, `/proc/meminfo`, optional ZFS ARC reclaimable memory, and `/proc/pressure/{cpu,memory}` PSI.
2. Optionally set `HOMESTREAM_HOST_TELEMETRY_FILE=/run/homestream/host-telemetry.json` in the worker environment.
3. Optional local LLM critic/vibe-tagger (completely inert unless configured):
   * `RECOMMENDER_LLM_URL` (e.g. `http://127.0.0.1:11434` for Ollama)
   * `RECOMMENDER_LLM_MODEL` (default `qwen2.5:3b`)
   * `RECOMMENDER_LLM_PROVIDER` (`ollama` or `openai`, default `ollama`)
   * Thresholds: `RECOMMENDER_LLM_MAX_HOST_CPU_PCT=55`, `RECOMMENDER_LLM_MAX_HOST_LOAD_PER_CORE=0.65`, `RECOMMENDER_LLM_MIN_HOST_FREE_RAM_MB=6144`, `RECOMMENDER_LLM_MAX_HOST_MEM_PCT=78`, `RECOMMENDER_LLM_MAX_HOST_SWAP_MB=512`, `RECOMMENDER_LLM_MAX_CPU_PSI=10`, `RECOMMENDER_LLM_MAX_MEM_PSI=5`.
   * Fails **closed** whenever host telemetry is missing or stale (>60s) unless `RECOMMENDER_LLM_REQUIRE_HOST_TELEMETRY=0`. Pre-checks headroom before every title and sends `keep_alive: 0` to immediately unload Ollama if host load rises mid-batch.
4. Optional offline MovieLens EASE^R collaborative filtering builder (zero idle RAM at runtime):
   * `python3 scripts/build-cf-ease.py --movielens-dir /path/to/ml-32m --sqlite /path/to/homestream.sqlite --min-ratings 20 --min-rating 3.5 --lambda 500 --top-k 50 --max-items 20000`
   * Precomputes top-K positive item-to-item neighbors into `recommender_cf_neighbors` (`source='movielens_ease'`).

Remote GPU Ollama, Wake-on-LAN & After-Midnight Backfills
---------------------------------------------------------

For an optional on-demand LAN GPU setup (Windows or Linux Ollama host that wakes on real Web/Android app use, stays awake while active, unloads models and sleeps when idle, and runs 3-phase backfills only between `00:00` and `07:00` local time when idle):

* Full guide: [../../docs/ai-recommender-setup.md](../../docs/ai-recommender-setup.md)
* Environment template: [ai-recommender.env.example](ai-recommender.env.example)
* Windows automated installer & awake guard: `windows-ollama/install-ollama-host.ps1` and `windows-ollama/ollama-awake-guard.ps1`

