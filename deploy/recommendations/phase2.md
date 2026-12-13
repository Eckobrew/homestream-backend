Phase 2: provider budgets and deeper feeds
=========================================

This phase is local until explicitly deployed. Keep the step-1 production snapshot and backups for rollback.

TMDB and Trakt reads now share a persistent cache, daily counters, short-window counters, cooldowns and request leases in the existing SQLite database. Both API and worker must use the same absolute DATA_DIR on a local filesystem. Credentials and resource identifiers are hashed before storage; plaintext API credentials are not stored in cache keys or usage tables.

Optional environment settings (set identically for API and worker):

- TMDB_DAILY_REQUEST_BUDGET=5000
- TRAKT_DAILY_REQUEST_BUDGET=1000

These are HomeStream safety ceilings, not claims about the providers' official daily quotas. Set a lower value if the account has other consumers; this process cannot count external applications' usage. Invalid values disable new requests. Zero permits cache hits but blocks new requests. Counters reset by UTC date and survive restarts. Failed attempts consume budget conservatively.

Fifteen percent of each daily allowance is reserved for interactive requests. Background work also leaves concurrency and short-window capacity available. The worker marks all its requests as background. TMDB recommendations, discovery, similarity and trends are background even when requested by the API. Admin connection checks are interactive. HTTP 429/503 responses produce shared cooldowns that honour Retry-After. No automatic paid upgrade exists.

Cache TTLs preserve existing adapter refresh intervals, capped at 24 hours. Cache-Control no-store/no-cache/private prevents persistence; max-age, s-maxage, Age and Expires can shorten retention. Only requested app resources are cached, not a catalogue mirror. At most 10,000 response entries are retained; the worker prunes expired data each minute. Cached metadata must not be used after its provider integration is removed. Turning an integration off stops that adapter's requests; expired data is pruned by the worker.

The recommendation selector now accepts up to 40 rows and 75 titles per row. Seed rows fetch up to four result pages and the genre pool covers up to 18 supported genres. Existing metadata evidence, sparse-row suppression and the two-row repetition cap remain. Sufficient relevant candidates are required; 3,000 placements is a maximum, not a guaranteed feed size.

The background worker allows longer candidate preparation than inline API development builds. Browsing sessions remain immutable after publication; this phase does not replace delivered rows or add enrichment displays.

Validation covers restart persistence, concurrent processes, leases, quota reservations, UTC reset, cooldowns, retention directives, title identity, and 40-by-75 selection. iOS is excluded.

For worker mode, completed profile/context feeds are reused for five minutes. Older completed feeds (up to 24 hours) can serve new sessions immediately while a refresh job runs. A failed refresh leaves that completed result intact. This is independent of provider response expiry: prepared recommendations remain session records, and provider adapters will not use expired raw responses.

OpenRC examples are included for the Alpine LXC. The log file must exist and be owned by the service account before supervise-daemon starts its child; the start_pre hook creates it. The systemd example is for other installations.
