Phase 3: internal enrichment and semantic evaluation
===================================================

All new evidence is backend-only. No ratings, revenue figures, source badges, explanation panels or tuning controls are added to the clients. Row labels retain their existing purpose. Missing enrichment is neutral and provider failure preserves the base ranker.

Metadata
--------

The worker enriches up to 16 previously unprepared candidate titles per build, with a six-second scheduling budget. Already prepared titles are skipped so coverage advances on later builds. TMDB audience ratings use vote-count confidence. Reported movie grosses are compared only against TMDB observations released within three years, requiring eight peer observations; they are not treated as profit estimates or compared to TV. Awards and actual origin-country viewing interests add small supporting weights, not inferred user identities or claims about regional charts.

Wikidata awards are fetched only through verified Wikidata IDs returned by TMDB, with a shared default 200-request daily budget. Set WIKIDATA_ENRICHMENT=0 to disable. No Netflix charts, BFI ingestion, Google Trends, scraped reviews or paid endpoints are used. Existing TMDB/Trakt trends remain global signals, not purported country-specific viewing charts.

MDBLIST_API_KEY enables optional private-household ratings enrichment. The actual API response must match the requested TMDB ID and movie/show type. Only recognised critic-score sources are consumed; audience scores are separate, review text is not requested, and repeated underlying sources cannot manufacture extra agreement. Unknown review counts reduce confidence. Provider terms still apply: MDBList does not grant rights on behalf of underlying rating providers. HomeStream's integration is private, internal and noncommercial; public distribution needs its own review.

The MDBList daily ceiling cannot exceed 1,000 requests even if an environment override asks for more. Shared caching, reserved capacity, negative-result backoff and request leases use the phase-2 layer. Evidence records keep source, observation time and expiry and are not copied into MediaItem payloads. Raw responses and derived observations are capped at 24-hour retention here. Response cache directives can shorten both; no-store data is not retained as derived evidence either. Failed optional enrichments retry after 15 minutes. The key stays in the private server environment, never viewer configuration.

Local model
-----------

The optional CPU runtime uses onnxruntime-web WASM and a pure-JavaScript tokenizer. It works on Alpine without glibc, Python, GPUs or paid inference. Dependencies are optional; missing packages/files disable semantic support rather than the base feed. The runtime loads local model files only; no titles or viewing histories are sent to an inference provider.

Run `npm run semantic:prepare -- /path/to/minilm` explicitly to download the pinned Apache-2.0 MiniLM ONNX conversion. The revision and SHA-256 hashes of tokenizer/model files are fixed and verified. Set SEMANTIC_MODEL_DIR to that directory in the worker environment. Default behavior is shadow mode: semantic scores are measured but not applied to ranking.

Embeddings are cached by canonical title, model version and text hash, and expire after 24 hours. Multiple normalized taste centroids preserve different interests, using only the current profile's history. Each build computes at most 16 missing history and 16 missing candidate embeddings, progressing over time. Existing complete Netflix history still feeds the baseline taste model; semantic coverage is limited to titles with sufficient text.

`npm run semantic:benchmark -- MODEL_DIR [HISTORY_JSON] [REPORT_JSON]` measures CPU/memory use and can compare semantic retrieval against the lexical content component with chronological held-out distinct titles. That comparison cannot approve replacing the full ranking system: its report always has passed=false.

Promotion requires SEMANTIC_MODE=active plus SEMANTIC_APPROVAL_FILE pointing at a matching-model end-to-end-ranking report with passed=true, at least 20 held-out titles and improved recall. Until an adequate full-ranker evaluation exists, semantic support stays in shadow mode. Maximum applied semantic support is 0.5; external metadata support is capped at 1.5, below primary personal-taste contributions. Objective ratings/date/similarity rows retain their purpose-specific ordering.

LXC evaluation (2026-12-13)
---------------------------

A standalone, low-priority process on LXC 110 loaded the model in 823 ms and used approximately 202 MB RSS. A 500-candidate content-component comparison used 255 older Netflix titles as seeds and 40 newer held-out titles. Lexical recall@50 was 0.20; semantic recall@50 was 0.30. Total model load/inference/evaluation time was approximately 34 seconds. These observations support hardware suitability and further evaluation, not a production-ranking accuracy claim. Model remains in shadow mode.

The evaluation runs in /opt/native/evaluation, outside the live application. Its private history input is not uploaded to third-party inference services. Phase 3 was deployed to LXC 110 on 2026-12-13. The API and worker passed live feed and enrichment checks, and the worker recorded semantic shadow results for 16 of 1,293 candidate titles in the first verified build. SEMANTIC_MODE remains shadow. Runtime/model files and the prior environment are covered by rollback artifacts in /opt/native/releases/enrichment-20261213-202227. iOS is excluded.
