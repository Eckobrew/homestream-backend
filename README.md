# HomeStream Backend

Node.js 22 backend for HomeStream, providing the Native Media Engine, FFmpeg VA-API CQP transcoder, SQLite state store, integration clients, and versioned REST/OpenAPI/Kotlin API contract.

Part of the [HomeStream](https://github.com/Eckobrew/homestream) platform.

## Key Capabilities

- **Native Media Engine** (`src/lib/native-media.ts`): Scans `/movies` and `/tv`, reconciles disk removals, matches TMDB metadata/certifications/episode titles, detects multi-version files, and generates keyframe-only Trickplay VTT sprite sheets (`-skip_frame nokey`).
- **FFmpeg HLS Transcoding** (`src/lib/native-transcode.ts`): Hardware-accelerated `h264_vaapi` encoding in CQP mode (`-rc_mode CQP -qp 21`) with software fallback, selectable text subtitles, and session-owned playback keepalive and cleanup via `/api/playback/progress`.
- **Integrations**:
  - **TMDB** for metadata, episode names, age ratings, related titles and keyword/people discovery.
  - **Trakt** for optional public related-title and trending suggestions. Configure the Client ID under Admin → Integrations (or `TRAKT_CLIENT_ID`); no Client Secret or account/history sync is required. HomeStream uses Trakt but is not endorsed or certified by Trakt.
  - **Radarr & Sonarr** with live `/api/v3/qualityprofile` selection.
  - **slskd (Soulseek)** with configurable audio quality (`mp3-320`, `flac`, `any-lossless`, `mp3-any`) and Spotify/Exportify playlist import.
  - **qBittorrent**, **Bookshelf**, **YouTube (`yt-dlp`)**.
- **Security & Profiles**: Signed session cookies, LAN/proxy-aware auth (`withParentalControls`), Kids profile restrictions, and SyncPlay room membership checks.

## Documentation

- [Native Media Engine & Transcoding](docs/native-engine.md)
- [API & Contract Generation](docs/api-contract.md)
- [Custom Cast Receiver](docs/custom-cast-receiver.md)
- [AI Recommender & On-Demand GPU Setup](docs/ai-recommender-setup.md)

## Development

```bash
npm ci
npm run lint
npm run build
npm test
```

## Contract Sync

```bash
npm run contract:generate
npm run contract:kotlin
npm run contract:check
npm run contract:test
```

## Recommendation sources and optional sections

Recommendations combine TMDB recommendations/similar/discovery, metadata matching, Trakt (when enabled), household taste signals and the local library. Candidates are deduplicated by media type and TMDB ID. Reciprocal rank fusion caps correlated TMDB evidence before the existing personalised row ranking and playback exclusions run. Plot/keyword/people matching is a content heuristic, not an embedding model or Netflix API.

Trakt requests are read-only, cached for six hours, limited to four concurrent requests and backed off on rate limits. At most three viewing seeds and 24 hydrated candidates are used per feed build, within a six-second provider budget. Missing credentials or upstream failures preserve the other sources. Public related-title lookups disclose the selected seed title IDs to Trakt; no profile ID, imported history file, watch log or rating is uploaded.

The administrator metrics endpoint `/api/v1/recommendations?metrics=true` reports source exposures, starts, sustained viewing (120 measured seconds), attempts and failures. Source weights stay neutral until 30 profile exposures and then adjust conservatively within 0.8–1.2. These are overlapping, observational source credits, not a causal experiment. Candidate provenance expires after one day; outcomes are retained for 90 days and reports use 30 days. Resetting a profile clears its source learning too.

Admin → Integrations also has an instance-wide **YouTube section** switch. Disabling it hides the hub in updated web/Android/iOS clients, rejects hub browsing and mutations, and pauses subscription polling and queued downloads without deleting their state. Shared thumbnail and movie/TV trailer playback endpoints remain available. Existing downloads already in progress are allowed to finish.

## Optional AI Recommender & Remote GPU Ollama

HomeStream optionally connects to a local or LAN Ollama GPU host for plot-specific vibes/hooks, GPU embeddings, Taste Dossiers, Critic v2, Watch Together blends, natural-language search, spoiler-safe recaps, YouTube TL;DR summaries, AI mood playlists, book mood matching, and vision-based poster selection—complete with Wake-on-Use, idle sleep unloading, after-midnight backfills, and offline deterministic fallbacks. See [docs/ai-recommender-setup.md](docs/ai-recommender-setup.md) and [deploy/recommendations/ai-recommender.env.example](deploy/recommendations/ai-recommender.env.example).
