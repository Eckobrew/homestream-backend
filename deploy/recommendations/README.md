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
