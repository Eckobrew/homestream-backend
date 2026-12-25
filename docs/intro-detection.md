# Intro, recap and credit analysis

HomeStream combines named chapters, Chromaprint audio matching, title-card OCR, visual credit detection and silence-based boundary refinement. The implementation uses public tool formats and an independent matcher; it does not include Jellyfin Intro Skipper source code.

## Runtime tools

Install FFmpeg, `fpcalc`, Tesseract and English OCR data. Alpine packages: `chromaprint tesseract-ocr tesseract-ocr-data-eng`; Debian packages: `libchromaprint-tools tesseract-ocr tesseract-ocr-eng`. No external lookup or OCR service is used.

Decoding, filter graphs and OCR run with one worker thread at low process priority. Analysis waits while playback is active. A playback request interrupts the current tool; it retries after the player becomes idle. Shutdown terminates tools and cancels waiting work.

## Detection methods

- **Named chapters** supply intro, recap and credit boundaries without analysis.
- **Recap captions** look for explicit “Previously on…” markers in text subtitles and SRT/VTT sidecars, including untagged sidecars. English and several European language markers are supported. The opening search covers the first quarter of the episode, capped at ten minutes, so a recap can follow an intro or cold open. The recap starts at the marker, preserving earlier new footage. Its end requires an authored chapter start or the start of a continuous black interval lasting at least one second, supported by a subtitle gap of at least four seconds. The last completed cue must be within three seconds before the transition; a cue crossing the transition rejects it. All marker-bearing subtitle tracks must support the transition. Boundaries must be 15–120 seconds after the marker and no later than a subsequent intro. An earlier intro does not truncate the search. A scan extends two seconds beyond the end limit to confirm fades crossing it. A dialogue gap or inferred intro timestamp alone supplies no boundary.
- **Recap audio fallback** compares short recurring Chromaprint stings of 3–15 seconds within the first two minutes. It requires a black ending lasting at least two seconds and excludes stings overlapping a known intro. Later stings preserve preceding footage. A subtitle marker with no confirmed ending is not replaced by an unrelated audio guess. These methods follow the evidence approach used by Jellyfin Intro Skipper; they are independently implemented, not a copy of its code or every configuration option. Unanchored black-only detection is not enabled.
- **Recap review** keeps these new detections below the automatic approval threshold. Approving a candidate exposes Skip Recap through existing playback APIs. The old Will Trent S4E2 caption-gap proposal at 0:41.166 was unverified; a real idle scan must confirm the montage ending before a replacement timing is offered.
- **Chromaprint** compares recurring audio at different positions across a season. Several reference and neighbouring episodes are compared. Automatic segments need compatible boundaries from at least two independent peer episodes and mean similarity >=0.90. A single-peer or weaker match is offered for review. Scores express audio similarity, not a calibrated probability.
- **Title text** is a fallback when audio cannot identify an intro. Keyframes in the first quarter of an episode (at most ten minutes) are checked for its series title. Subtitle-sized/lower-screen dialogue text is excluded. Positive frames trigger a short 2-fps refinement clip; several matching frames are required for publication. Isolated hits remain review candidates. Only the visible title-card interval is marked, not an assumed longer opening.
- **Visual credits** checks the final five minutes of an episode or final fifteen minutes of a movie, bounded to the final 30% of its runtime. Sustained credit-role text or dense multiline credits must occur on a dark or low-saturation, nearly uniform background. Black frames alone are insufficient. Non-credit samples split segments; short dense analysis refines the end rather than assuming the rest of the file contains no post-credit scene.
- **Silence** refines already approved automatic boundaries within 1.5 seconds. Start can move later and end earlier; it cannot expand a skip into unverified dialogue. Silence alone does not create a segment.

Missing or unusable evidence leaves no automatic skip. Visual analysis also works for standalone episodes and film credits. Existing recap chapters are retained; different episode recaps are not assumed to have identical audio.

## Storage and precedence

Recap extraction shares the cancellable idle gate and single-thread, low-priority tools used for intro/credit analysis. Existing subtitle extraction caches are reused; otherwise text is extracted only within the bounded opening window, without decoding video. Boundary confirmation decodes every frame in the bounded video window at reduced resolution. Black percentages use an adaptive threshold to account for fixed borders; isolated black frames are insufficient. Candidate metadata and negative results are cached by detector version, media identity, duration and subtitle source identity. Sidecar changes invalidate the season signature. Missing markers or missing boundaries produce no candidate. No recap scan is started automatically by preparing this source change.

Explicit manual edits, including an empty list disabling skips, override automatic results. Named chapters override detected segments of the same type. Automatic timings are stored separately and invalidated when the media version, size or modification time changes. Approving a review candidate preserves other effective segment types.

Raw fingerprints and visual evidence (including OCR words and frame timestamps) are cached in SQLite by file identity, detector/evidence version, window and sample mode. Images are not retained. Failed, cancelled and partial tool outputs are not committed as complete evidence. Completed season/movie signatures avoid re-analysis until media, chapter/manual settings or detector logic changes. One file's analysis failure does not prevent remaining files from being checked; incomplete seasons are retried.

The scheduler starts one minute after backend startup and checks every 15 minutes. `POST native/library` with `action: introDetectionStart` accepts `seriesId` (also accepts a movie ID) and optional `seasonNumber` for a targeted rescan. The normal administrator authorization applies. Status includes phase, errors, counts and cache usage. Players receive separate `intro`, `recap` and `credits` segments through their existing playback endpoint.

## Supplied timestamps

The web manual editor supports JSON import with times measured in seconds on the original video timeline:

```json
{
  "items": [
    {
      "fileId": "nat-f-example",
      "segments": [
        { "type": "intro", "startSeconds": 45, "endSeconds": 95 },
        { "type": "credits", "startSeconds": 2500, "endSeconds": 2580 }
      ]
    }
  ]
}
```

For the selected file, `{ "segments": [...] }` is also accepted by the web importer. An empty `segments` list disables skips for that file. Imports validate every file and interval before applying the complete batch atomically; no earlier file is changed if a later entry is invalid. The API action is `importSkipSegments` with an `items` array (1–200 unique files, at most 20 segments per file).

Sources: https://github.com/intro-skipper/intro-skipper/wiki/Settings-%E2%80%90-Tracks, https://github.com/acoustid/chromaprint, https://ffmpeg.org/ffmpeg-filters.html, https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html

## GPU-assisted sampling

On Linux, analysis uses VA-API decoding and scaling when the configured Intel GPU advertises the source's decode profile. Full-resolution frames stay on the GPU until resized to at most 512×288, then the small frames are downloaded for statistics and OCR. Sparse keyframe and dense refinement sampling preserve the same source timeline. Existing CPU-generated evidence remains reusable.

The native hardware preference is respected (`none` keeps analysis on CPU; `auto`, `vaapi` and Intel `qsv` settings permit the VA-API analysis path). Missing devices, unsupported profiles and failed probes use the software path. A runtime failure retries the same clip in software and backs off that device/format for ten minutes; cancellation propagates instead of starting a fallback during shutdown. Intro status includes actual hardware/software sample-job and frame counts plus fallback counts.

This moves supported video decoding, resizing and ten-to-eight-bit surface conversion to the GPU. Chromaprint, silence detection, frame statistics and Tesseract OCR still use CPU. GPUs without HEVC Main10 decoding cannot offload Will Trent's ten-bit decode. A software-decode/GPU-scale experiment on that source used more CPU than the existing CPU-scale path and is not enabled.
