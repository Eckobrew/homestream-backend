Artwork caching and Android release
===================================

Deployed to LXC 110 on 2026-12-13. Rollback artifacts and the pre-deployment database backup are retained in /opt/native/releases/artwork-cache-20261213-203937. Android 1.1.1 (versionCode 18) was installed in place on the S26 with the same signing certificate; app data was retained.

The image proxy now keeps validated JPEG/PNG/WebP/AVIF/GIF responses under DATA_DIR/artwork, with metadata in the existing SQLite database. Existing host restrictions and parental checks run before cache access. Redirects, non-image content and payloads larger than 10 MiB are rejected. Native/scoped artwork URLs are not fetched by the external warmer.

ARTWORK_CACHE_MAX_BYTES defaults to 536870912 (512 MiB), with a 5,000-entry ceiling and approximate LRU eviction. Upstream cache directives constrain retention; private/no-store/no-cache responses are not persisted. Normal default TTL is one day, capped at seven days for cacheable long-lived artwork. Expired entries and orphaned partial files are cleaned. Atomic file publication and cross-process leases deduplicate API/worker requests. Host rate-limit cooldowns respect Retry-After; failed downloads back off.

The worker publishes the prepared feed before warming artwork. It queues up to 256 unique sources: the first hero and leading four cards in each row, using card-sized TMDB backdrops. Two background fetches run at once, leaving request capacity for actual browsing. Shutdown discards queued prefetch work and drains active requests before closing the database.

Web cards already resize original-resolution TMDB backdrops. Android cards now request the corresponding w780 images while leaving smaller posters and scoped/native URLs intact. Coil retains its existing 16/32 MiB memory and 256 MiB disk limits; its separate image dispatcher allows six requests total and four per host. Playback HTTP clients are unaffected.

Verification: 148 backend tests, 75 Android unit tests, backend/release builds and release lint passed. The release certificate matched the installed app. Live checks observed a miss followed by a disk hit for the same image, healthy feed pagination, and a browser feed with no page errors. MiniLM remains in shadow mode; normal viewing and recommendation telemetry continue collecting evidence without enabling semantic ranking.
