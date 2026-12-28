# AI Recommender & On-Demand GPU Setup Guide

HomeStream's AI recommender layer is completely optional and degrades gracefully when no GPU or LLM host is configured or when your gaming PC is asleep.

When connected to an Ollama host (for example, a Windows or Linux desktop with an NVIDIA GPU on your LAN), HomeStream adds:

- **Vibe & Hook Tagging:** Plot-specific vibes, mood, pacing, `cognitive_load`, `ending_type`, kids-warning flags, and spoiler-free viewer hooks.
- **GPU Embeddings:** Semantic title vectors via `nomic-embed-text`.
- **Taste Dossiers, Rich Critic v2, Unexpected Bridges, Editorial Row Curation & Watch Together Blends:** Personalized multi-profile reasoning generated during idle overnight windows.
- **Interactive AI Features:** Natural-language search, spoiler-safe series recaps, YouTube TL;DR summaries, AI music mood playlists, book watch-mood matching, download explanations, and vision-based poster style selection (`qwen2.5vl:3b`).
- **Offline Deterministic Fallbacks:** When the GPU host is asleep, natural-language search, spoiler-safe recaps, and YouTube TL;DR fall back locally in milliseconds without waking or blocking on the GPU PC and without poisoning AI caches.

---

## Hardware Tiers & Model Sizing

| Tier | Host Setup | Recommended Models | Notes |
| --- | --- | --- | --- |
| **No LLM** | Default (leave `RECOMMENDER_LLM_URL` unset) | None | Uses built-in schema-3 recommender, MiniLM embeddings, and optional MovieLens EASE^R neighbors. |
| **CPU-only / Co-located** | Same host as backend | `qwen2.5:1.5b` (or `0.5b`) | Enable `host-telemetry.py` + `HOMESTREAM_HOST_TELEMETRY_FILE` so background runs yield under host load. |
| **6–8 GB VRAM GPU** | Separate LAN PC (e.g. GTX 1070 / RTX 2060+) | `qwen2.5:7b`, `nomic-embed-text`, `qwen2.5vl:3b` | Set `OLLAMA_MAX_LOADED_MODELS=1` so the worker cleanly swaps phases without VRAM OOM. |
| **12–24 GB VRAM GPU** | Separate LAN PC | `qwen2.5:14b` or `qwen2.5:7b`, `nomic-embed-text`, `qwen2.5vl:3b` | Faster tagging/critics; `OLLAMA_MAX_LOADED_MODELS=1` is still recommended unless keeping multiple models resident. |

---

## How the On-Demand Power Lifecycle Works

1. **Wake-on-Use (Web & Android):**
   - Active user requests on Web (`/api/*`, `/api/v1/*`) and Android (`/api/mobile/v1/*`) — browsing home/categories/library/media, search, Watch Together, playback, streams, music/books/YouTube actions, profile switching, and remote commands — record activity and trigger a **non-blocking** Wake-on-LAN magic packet if the GPU PC is asleep.
   - Passive background polls and asset requests (`/health/*`, `/recommender`, `/home?utilityOnly=1`, `/requested`, `/downloads*`, `/music/import-status`, `/books/queue`, `/youtube/queue`, `/youtube/archive`, `/trailer`, `/continue-watching`, `/sessions`, `/image`, idle/paused heartbeats, and `HEAD` requests) are **excluded**, so unattended tabs or parked TVs never keep the PC awake.
2. **Keep Awake While Active, Sleep When Idle:**
   - While someone is actively using Web or Android, `recommendation-worker` keeps `RECOMMENDER_LLM_MODEL` warm (`keep_alive: "10m"`, refreshed every 4 minutes).
   - On the GPU host, the awake-guard task checks `/api/ps` every 15 seconds and holds a sleep inhibit lock only while at least one model is loaded in VRAM.
   - Once app activity stops for `RECOMMENDER_LLM_APP_IDLE_MINUTES` (default `10`), the worker unloads loaded models (`keep_alive: 0` via `/api/ps`), the awake-guard releases the lock within ~15 seconds, and the GPU PC sleeps on its normal AC idle timeout (e.g., 20 minutes — ~30 minutes total after you stop using HomeStream).
3. **After-Midnight Idle Backfills:**
   - Heavy background draining (vibes, rich vibes/hooks, music/books/YouTube, Taste Dossiers, Critic v2, Bridges, Curated Rows, Watch Together, GPU embeddings, and vision poster styles) runs **only** inside `[RECOMMENDER_LLM_BACKFILL_START_HOUR, RECOMMENDER_LLM_BACKFILL_END_HOUR)` in your server's local timezone (default `0` to `7`, i.e., `00:00–06:59`) when no user is actively using the app.
   - If a user opens HomeStream during an overnight backfill, the worker yields the GPU immediately for interactive AI.
   - The worker drains in 3 VRAM-safe phases: **text/aux (`qwen2.5:7b`)** → unload → **embeddings (`nomic-embed-text`)** → unload → **vision posters (`qwen2.5vl:3b`)** → unload and sleep.

---

## Option A: Windows GPU PC Setup

1. **Install Ollama** on Windows from <https://ollama.com>.
2. **Configure BIOS & Network Adapter Wake-on-LAN:**
   - In motherboard BIOS/UEFI: enable **Wake on PCI-E / LAN** (and disable **ErP / Deep Sleep** if present).
   - In **Device Manager → Network Adapters → your Ethernet adapter → Properties → Advanced**:
     - Enable **Wake on Magic Packet**
     - Disable **Wake on pattern match** (prevents unrelated LAN broadcasts from waking the PC)
3. **Run the automated setup script** from an Administrator PowerShell window (replace `<HOMESTREAM_SERVER_IP>` with your HomeStream backend/CT LAN IP):

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\deploy\recommendations\windows-ollama\install-ollama-host.ps1 `
  -HomeStreamServerIp <HOMESTREAM_SERVER_IP> `
  -IdleSleepMinutes 20 `
  -MaxLoadedModels 1
```

What this script configures:
- Machine-level env vars: `OLLAMA_HOST=0.0.0.0:11434`, `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_FLASH_ATTENTION=1`.
- Scoped Windows Firewall rule (`HomeStream Ollama LAN`) permitting TCP `11434` **only** from `<HOMESTREAM_SERVER_IP>`.
- Hidden `SYSTEM` scheduled task (`HomeStreamOllamaAwakeGuard`) running `ollama-awake-guard.ps1` at startup to hold `ES_SYSTEM_REQUIRED` while `/api/ps` reports any loaded model and release it immediately when empty.
- AC sleep timeout via `powercfg /change standby-timeout-ac 20`.
- Pulls `qwen2.5:7b`, `nomic-embed-text`, and `qwen2.5vl:3b` (if Ollama is installed and running).
- Prints your active adapter MAC address to copy into `RECOMMENDER_LLM_WOL_MAC`.

4. Restart Ollama (or reboot) once so the new machine-level `OLLAMA_HOST` setting takes effect.

---

## Option B: Linux GPU Host Setup

1. **Configure Ollama** via `systemctl edit ollama` (or equivalent init env):

```ini
[Service]
Environment="OLLAMA_HOST=0.0.0.0:11434"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_FLASH_ATTENTION=1"
```

2. **Restrict firewall access** to your HomeStream server IP (example with `ufw`):

```bash
sudo ufw allow from <HOMESTREAM_SERVER_IP> to any port 11434 proto tcp
```

3. **Pull models:**

```bash
ollama pull qwen2.5:7b
ollama pull nomic-embed-text
ollama pull qwen2.5vl:3b
```

4. **Enable Wake-on-LAN (Magic Packet only):**

```bash
sudo ethtool -s <nic> wol g
```

Persist this via NetworkManager (`nmcli connection modify <conn> 802-3-ethernet.wake-on-lan magic`) or a systemd oneshot unit.

5. **Keep awake while VRAM models are loaded:**
   Run a lightweight loop/timer that checks `http://127.0.0.1:11434/api/ps` every 15 seconds and runs `systemd-inhibit --what=sleep` only while `models` is non-empty, releasing it as soon as `/api/ps` returns `{"models":[]}` so your system's normal idle suspend timer puts the machine back to sleep.

---

## Configuring HomeStream Backend & Worker

Copy the variables from [deploy/recommendations/ai-recommender.env.example](../deploy/recommendations/ai-recommender.env.example) into the environment file shared by `homestream-backend` and `homestream-recommendations`, replacing the placeholder IP and MAC with your GPU host values.

Key tips:
- **Set your local timezone (`TZ`)** on the host/container (for example `TZ=Europe/London`) so `RECOMMENDER_LLM_BACKFILL_START_HOUR=0` and `RECOMMENDER_LLM_BACKFILL_END_HOUR=7` match your real midnight–7 AM window.
- **Keep `RECOMMENDER_LLM_URL` reachable over LAN** from the HomeStream host/container (Docker bridge or LXC must be able to send UDP broadcast packets to `RECOMMENDER_LLM_WOL_BROADCAST` port `9` for Wake-on-LAN — use host networking or a LAN-attached LXC if WoL packets cannot cross Docker NAT).
- **Restart both `homestream-backend` and `homestream-recommendations`** after editing the env file.

---

## Optional: Initial Full Vibe Backfill

For a fresh library with thousands of titles, you can run the standalone backfill script once while your GPU host is awake:

```bash
RECOMMENDER_LLM_SKIP_VIBE_WARMUP=1 # set in worker env, or write script PID to /tmp/llm-vibe-backfill.pid
DB_PATH=/app/data/homestream.sqlite \
RECOMMENDER_LLM_URL=http://<GPU_HOST_IP>:11434 \
RECOMMENDER_LLM_MODEL=qwen2.5:7b \
node scripts/backfill-llm-vibes.mjs
```

The script is resumable — stopping it with `Ctrl+C` or `SIGTERM` exits cleanly after the current item and skips already-tagged rows on the next run.

---

## Verification & Troubleshooting

Check live WoL and pending-work status from an admin session on `/api/v1/recommender` (look at `llmCritic.wol`):
- `enabled: true`, `macConfigured: true`, `wakeOnAppUse: true`
- `appActive`: flips `true` on real Web/Android activity and returns `false` after `appIdleMinutes`
- `inBackfillWindow`: `true` only between `backfillStartHour` and `backfillEndHour` local time
- `nextWakeDecision.reason`: shows `outside-backfill-window`, `app-active`, `no-pending-work`, `cooldown`, or `threshold-met`

Common issues:
- **PC won't wake:** Verify BIOS Wake-on-LAN/PCI-E is enabled, ErP is off, NIC MAC matches `RECOMMENDER_LLM_WOL_MAC`, and UDP broadcast packets reach the LAN subnet (Docker bridge NAT blocks L2 broadcast by default).
- **PC wakes unexpectedly:** Disable **Wake on pattern match** in the Windows NIC adapter properties; keep only **Wake on Magic Packet** enabled.
- **PC won't sleep after idle:** Check `curl http://<GPU_HOST_IP>:11434/api/ps` (must return `{"models":[]}` once idle) and run `powercfg /requests` on Windows to verify no other app is holding a sleep lock.
- **VRAM out-of-memory on 8 GB GPUs:** Confirm `OLLAMA_MAX_LOADED_MODELS=1` is set in the machine/service environment and restart Ollama.
