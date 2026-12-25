# Playback lifecycle and subtitle support

Each native HLS job belongs to a profile and a playback session. Stop cancels pending preparation as well as registered jobs. A bounded, in-memory stopped-session cache prevents delayed work from creating another encoder for that stopped session. Entries expire after 30 minutes; clients use a new playback-session ID for a new viewing session. Cancelling a request also cleans resources registered after the cancellation.

For an already authenticated profile, playback-stop cleanup runs before database-backed progress/profile work. Closing a player before it becomes ready still sends a stop report. A zero-position stop with a playback-session ID releases work without replacing an existing resume bookmark. Authentication and parental restrictions still apply.

An encoder receives SIGTERM, with SIGKILL after three seconds if it has not closed. The encoder slot is released on process exit, not merely when a stop is requested. Output removal runs after process close. Recent lifecycle events distinguish start, stop request/reason, force-kill, process exit, files removed and cleanup failure. A stopped job remains visible as stopping/cleaning until output cleanup succeeds or reports failure. No raw media URLs, tickets, file paths or FFmpeg arguments appear in these events.

`GET /api/native/library?view=streams` exposes active jobs plus pending/stopping counts and the most recent 256 lifecycle events to the existing administrator interface. These snapshots do not reap jobs or access the database for their contents. Reaping runs independently every ten seconds: an unconsumed negotiation expires after 60 seconds, while consumed streams use the configured idle timeout (minimum five minutes). Paused viewers' heartbeats retain their stream. Successfully finishing encoding retains buffered playback; it is not treated as a viewer stop.

History is bounded process memory and is reset by a backend restart. Startup orphan cleanup remains restricted to FFmpeg HLS writers in HomeStream's own output tree and preserves owned processes and unrelated services.

Burn-in subtitle playback is removed. API requests specifying `burnSubtitleIndex` are rejected before creating a job, and the obsolete image-subtitle setting stays disabled. Embedded text and SRT/VTT sidecar subtitles remain selectable. Bitmap-only tracks are not offered. Android and web menus show readable language labels, including forced and external variants. Subtitle selection does not restart video encoding.

Validate with the lifecycle, native-session, native-playback, playback-database and transcode-processes tests; Android subtitle-label, preferences and timeline tests; and web player checks/browser subtitle tests. Tests use local fixtures and do not contact or control a live player.
