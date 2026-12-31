# Meeting transcription (self-hosted speech-to-text)

> **This is a proposal, not committed work.** Nothing here is built, scheduled or
> promised. It records one design so the discussion can start from it; the
> roadmap is [TODOS.md](../../TODOS.md).

The [meeting recording pilot](../MEETING_RECORDINGS.md) captures microphone
audio with an in-call recording indicator and transcribes the saved recording after the call.

## Goal

Let people in an office room turn on live voice-to-text. While it is on,
everyone in the room sees captions with the speaker's name, and when it stops
the workspace keeps a searchable transcript. No audio or text leaves your
server: speech recognition runs in a container next to LiveKit.

Out of scope for the first version: storing audio recordings, AI summaries,
translation, and transcribing DM calls (there are none).

## Decision: how audio reaches the recognizer

| Option | Verdict | Why |
|---|---|---|
| Browser Web Speech API | Rejected | Chrome and Safari send audio to Google/Apple. Not self-hosted. |
| Whisper in the browser (WASM) | Rejected | Several hundred MB per client, slow on laptops, every participant would transcribe everyone. |
| Each browser uploads mic audio to Next.js | Rejected | Duplicates the WebRTC upload, turns the single-instance Next.js app into an audio ingest server. |
| LiveKit Egress to file, transcribe after the call | Later, optional | Needs the heavy `livekit/egress` service and gives no live captions. Only worth it if you also want audio recordings. |
| **LiveKit Agent joins the room and subscribes to audio** | **Chosen** | LiveKit already carries every participant's audio as a separate track. A bot participant subscribes to those tracks and feeds them to a local model. One track per user means speaker attribution is free (no diarization). Works with the existing self-hosted LiveKit, no public ports. |

## Decision: speech recognition engine

The reference server has 4 shared vCPUs, 8 GB RAM and no GPU, and
already runs Next.js, LiveKit, Redis, and Caddy. The engine must be
CPU-friendly.

**Primary choice: `faster-whisper` (CTranslate2 build of OpenAI Whisper)**
with the `small` model in int8, in-process in the Python agent, gated by
Silero VAD so only speech segments are decoded. Fully offline after the model
is downloaded once. MIT-licensed model and runtime.

- Expected footprint: ~0.5 GB RAM for `small` int8, ~1.5 GB for `medium`.
- With VAD gating, a meeting where one person speaks at a time costs about
  1x real-time of speech, so one meeting fits in 1–2 cores.
- Quality: `small` is good for clear English; `medium` is noticeably better
  but roughly 3x slower. Model name is an env var, so it can be tuned per host.

**Alternatives to keep in mind** (swap behind the same STT interface):
`sherpa-onnx` streaming Zipformer (lower latency, smaller, true streaming) or
NVIDIA Parakeet via onnx (fast on CPU, English-only). Decide after the spike.

**Phase 0 is a spike** (half a day): run `faster-whisper` on the production
host (or a clone of it) against a 5-minute two-person recording, measure
real-time factor and RAM for `base`, `small`, `medium` int8. This decides the
default model and how many concurrent transcriptions we allow.

## Architecture

```
Browser (office-room.tsx)
  │  Start/Stop transcription  ──server action──►  Next.js app
  │  Live captions ◄── lk.transcription text stream ─┐   │ AgentDispatchClient.createDispatch(room, "transcriber")
  │                                                  │   │ RoomServiceClient.removeParticipant(...) on stop
  ▼                                                  │   ▼
LiveKit SFU  ◄── audio tracks ──  transcriber agent (new container, Python)
                                   ├─ Silero VAD per participant track
                                   ├─ faster-whisper (CPU, int8)
                                   ├─ publishes captions to the room (text stream)
                                   └─ POST final segments ──► Next.js /api/transcripts/ingest  ──► SQLite
```

Containers in production: `app`, `livekit`, `redis`, `caddy` + new
`transcriber`. The transcriber talks only to `livekit:7880` and `app:3000`
over the compose network. No new public ports, no Caddy change.

### Why the agent writes through the app, not into SQLite directly

SQLite has one writer and lives in the `app` container's volume. The agent
posts finished segments to an authenticated ingest route; the app does the
insert. This also keeps all authorization in one place.

## Data model (`src/lib/db/schema.ts`, one generated migration)

```
transcripts
  id               text pk
  office_id        → offices.id (cascade)
  workspace_id     → workspaces.id (cascade)   (denormalized for listing)
  started_by_id    → users.id (set null)
  status           'starting' | 'active' | 'ended' | 'failed'
  language         text (e.g. 'en')
  model            text (e.g. 'small-int8')    for later quality debugging
  started_at, ended_at, created_at

transcript_segments
  id               text pk
  transcript_id    → transcripts.id (cascade)
  speaker_user_id  → users.id (set null)       from the LiveKit identity (= user id)
  speaker_name     text                        snapshot, in case the user is deleted
  text             text
  start_ms, end_ms integer                     offsets from transcript.started_at
  created_at
```

Index on `(transcript_id, start_ms)` and `(workspace_id, started_at)`.
Transcript list and detail pages read from these two tables only.

## Server side (Next.js)

**`src/actions/transcripts.ts`** (same pattern as other actions: `getCurrentUser`,
membership check, zod, `ActionResult`, `revalidatePath`):

- `startTranscription(officeId)`: member of the office's workspace; refuse if
  a transcript for that office is `starting|active`; refuse with "busy" if the
  global active count ≥ `TRANSCRIBER_MAX_CONCURRENT` (from the spike); insert
  `transcripts` row; call `AgentDispatchClient.createDispatch(roomName,
  "transcriber", { metadata: JSON.stringify({ transcriptId, language }) })`.
- `stopTranscription(transcriptId)`: starter, any current room participant,
  or workspace owner; `RoomServiceClient.removeParticipant(room, agentIdentity)`;
  the agent flushes and the ingest route's `end` call marks it `ended`.
  Also mark `ended` directly as a fallback if the agent is already gone.
- `listTranscripts(workspaceId)`, `getTranscript(id)`, `deleteTranscript(id)`
  (starter or workspace owner).

**`src/app/api/transcripts/ingest/route.ts`**: `POST` with
`Authorization: Bearer ${TRANSCRIBER_SECRET}` (shared secret, not a user
session). Body is one of `{ type: "segments", transcriptId, segments: [...] }`,
`{ type: "started", transcriptId }`, `{ type: "ended", transcriptId, reason }`.
Validates with zod, upserts by segment id (agent retries are safe), flips
status. Rejects if the transcript's `status` is `ended`.

**Agent identity.** The agent joins as identity `transcriber` with
`kind: AGENT`. Two existing places must ignore it:
- `GET /api/livekit/participants` dedupes by user id and must skip identities
  without a matching user (or skip `kind === AGENT`), so the sidebar never
  shows a "transcriber" person.
- `office-room.tsx` renders a tile per participant; filter out
  `ParticipantKind.AGENT` from `useParticipants()` and `useTracks()`.

**Token route** is unchanged for humans. The agent signs its own token inside
its container using the same `LIVEKIT_API_KEY/SECRET`, with `canSubscribe`,
`canPublishData`, and `canPublish: false`.

**Agent dispatch** needs `agent_name` matching, which LiveKit server supports
out of the box (no config change). The transcriber registers with
`agent_name="transcriber"` so it is only dispatched explicitly, never joins
rooms on its own.

## Transcriber service (`transcriber/`, new top-level directory)

Python, because `faster-whisper` and LiveKit's Silero VAD plugin are Python.
Small, single-purpose, ~200 lines.

- `pyproject.toml` / `requirements.txt`: `livekit-agents`,
  `livekit-plugins-silero`, `faster-whisper`, `httpx`.
- `agent.py`:
  - `WorkerOptions(agent_name="transcriber", entrypoint_fnc=entrypoint,
    num_idle_processes=1, load_threshold=…)`.
  - `entrypoint(ctx)`: read `transcriptId` from `ctx.job.metadata`; connect
    with `AutoSubscribe.AUDIO_ONLY`; for each human participant's microphone
    track (now and on `track_subscribed`), start a `transcribe_track` task.
    Ignore screen-share audio.
  - `transcribe_track`: `rtc.AudioStream` → Silero VAD → when a speech
    segment ends, run `WhisperModel.transcribe` on the 16 kHz mono buffer →
    publish an interim/final caption to the room's `lk.transcription` text
    stream with attributes `lk.transcribed_track_id`, `lk.segment_id`,
    `lk.transcription_final` → append the final segment to a batch.
  - Flush batches to `${APP_INTERNAL_URL}/api/transcripts/ingest` every 2 s
    or 20 segments, with retry and backoff. On `ctx.add_shutdown_callback`
    flush and send `ended`.
  - Auto-stop: if no human participant remains for 60 s, send `ended` with
    reason `room_empty` and disconnect. Also stop after
    `TRANSCRIBER_MAX_MINUTES` (default 180).
- `Dockerfile`: `python:3.12-slim`, CPU-only CTranslate2, model downloaded at
  first start into a named volume (`transcriber_models`) so restarts and
  redeploys do not re-fetch ~500 MB. Image builds on arm64 Macs and x86 prod.
- Env: `LIVEKIT_URL=ws://livekit:7880`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`,
  `APP_INTERNAL_URL=http://app:3000`, `TRANSCRIBER_SECRET`,
  `WHISPER_MODEL=small`, `WHISPER_COMPUTE=int8`, `WHISPER_LANGUAGE=en`
  (empty means auto-detect, which costs an extra decode per segment).
- Logs: one line per segment with transcript id, speaker, duration, decode ms.

## Room UI (`src/components/office/`)

- **Control bar button** "Transcribe" (`Captions` icon) next to screen share.
  Keyboard shortcut `T` in `keyboard-shortcuts.tsx`.
- **Live state** comes from the room, not polling: transcribing is on when a
  `ParticipantKind.AGENT` participant is present. The button flips to "Stop",
  and a red pill in the header reads "Transcribing · started by Alex" using
  the participant's metadata. Late joiners see it immediately. Play the
  existing join chime variant so people in the room notice it start.
- **Starting state**: after `startTranscription` succeeds, show "Starting…"
  until the agent participant appears. If it has not appeared after 15 s,
  show "Transcriber is offline" and call `stopTranscription` to mark it
  `failed`. This is how we surface a missing or crashed worker without a
  worker-health API.
- **Captions**: `room.registerTextStreamHandler("lk.transcription", …)` in a
  small `useTranscriptionStream` hook (livekit-client 2.16 has this API;
  `@livekit/components-react` 2.9.17 has no ready hook). Render the last
  ~3 lines as an overlay at the bottom of the stage, speaker name in bold,
  interim text in grey. A toggle hides captions locally without stopping the
  transcript. Resolve speaker names from `room.remoteParticipants` by the
  `lk.transcribed_track_id` attribute.
- **Mute**: a muted mic publishes no audio, so nothing is transcribed.
  No special handling.

## Transcript pages (`src/app/(main)/workspace/[slug]/transcripts/`)

- `page.tsx`: list for members, newest first: office name, date, duration,
  started by, segment count. Links from the workspace sidebar ("Transcripts").
- `[transcriptId]/page.tsx`: header with office, time, participants; body is
  segments grouped by consecutive speaker, timestamps on hover. Actions:
  copy as Markdown, download `.txt`, delete (starter or owner, with confirm).
  Live transcripts show a "Live" badge and re-fetch every 5 s (same polling
  style as the sidebar) so someone outside the room can follow along.
- Later: full-text search via SQLite FTS5 over `transcript_segments.text`.

## Dev and ops plumbing

- `docker-compose.yml`: add `transcriber` under a `transcription` profile so
  `make dev` stays fast. New Make targets per the house rule of putting
  repeatable procedures in the Makefile:
  - `make transcriber` builds and starts it (`node scripts/dev.mjs compose
    --profile transcription up -d --build transcriber`).
  - `make transcriber-logs`.
- `docker-compose.production.yml`: add `transcriber` with `depends_on:
  livekit, app`, `restart: unless-stopped`, `mem_limit: 3g`, the models
  volume. `.env.production.example` gains `TRANSCRIBER_SECRET`,
  `WHISPER_MODEL`, `WHISPER_LANGUAGE`. The release publishes its image with
  the rest.
- `.env.example` gains the same keys with dev defaults;
  `tests/dev-setup.test.mjs` checks them.
- `make doctor` reports whether the transcriber container is running and
  whether the model cache is populated.
- `PRODUCTION.md`: section on model choice, RAM headroom, and how to move
  the transcriber to a separate (GPU) host later: it only needs the LiveKit
  WebSocket URL and the app URL, so pointing `LIVEKIT_URL` at
  `wss://livekit.<domain>` and `APP_INTERNAL_URL` at the public app URL moves
  it with no code change.
- `CLAUDE.md`: describe the agent, the identity filter, and the ingest route.

## Tests

- `tests/transcripts.test.mjs` with the existing `loadSource` harness:
  `startTranscription` refuses non-members, refuses a second active
  transcript per office, respects the concurrency cap, and calls a mocked
  `AgentDispatchClient`; ingest route rejects a bad secret, upserts
  duplicate segment ids, refuses segments after `ended`.
- `tests/livekit.test.mjs`: participants endpoint ignores the `transcriber`
  identity.
- `tests/dev-setup.test.mjs`: compose files define `transcriber`, env
  template has the new keys.
- `transcriber/tests/`: pure-function tests for segment batching and
  speaker mapping with `pytest`. No LiveKit in tests.
- Manual: two browsers in one room, start transcription, speak, confirm
  captions and the saved transcript; close both tabs, confirm auto-stop.

## Privacy and consent

- Everyone in the room sees the red pill and hears the chime; late joiners
  see it on entry. This is the minimum for recording-consent norms.
- Only workspace members can read transcripts; deletion is available to the
  starter and the owner.
- No audio is stored. Transcript text stays in the SQLite file already
  covered by the server's backups (and by the off-server SQLite backup still
  on the production to-do list).
- Retention: `TRANSCRIPT_RETENTION_DAYS` (default unlimited) with a nightly
  cleanup in the app; add once someone asks.

## Phases and rough effort

| Phase | Work | Effort |
|---|---|---|
| 0 | CPU spike on the production host: model, real-time factor, RAM; set `TRANSCRIBER_MAX_CONCURRENT` | 0.5 day |
| 1 | `transcriber/` agent + Dockerfile, compose (dev profile + prod), env, Make targets. Captions appear in a room via `lk livekit-cli` test, nothing persisted yet | 2 days |
| 2 | Schema + migration, `transcripts` actions, ingest route, agent posts segments, tests | 1.5 days |
| 3 | Room UI: button, state pill, agent filtering in tiles and sidebar poll, captions overlay, shortcut | 1.5 days |
| 4 | Transcript list and detail pages, copy/download/delete | 1 day |
| 5 | Hardening: auto-stop, offline-worker timeout, concurrency gate, docs (`CLAUDE.md`, `PRODUCTION.md`), deploy | 1 day |

Total about 7–8 working days. Phases 1–2 can be built and tested without
touching the room UI, and phase 3 can start as soon as the agent publishes
captions.

## Risks

- **CPU contention on a 4-vCPU server.** Whisper competes with the SFU for 4 shared
  cores. Mitigations: int8 `small`, VAD gating, concurrency cap, `mem_limit`,
  `nice` in the container. Escape hatch: move the transcriber to its own host.
- **Latency.** Segment-based Whisper shows a caption 1–3 s after a pause,
  not word by word. Acceptable for meeting notes; if live readability matters
  more, switch the engine to `sherpa-onnx` streaming behind the same interface.
- **Accuracy for non-English or heavy accents.** `small` degrades; `medium`
  helps but needs the bigger host. Language is configurable per deployment.
- **Agent crash mid-meeting.** Segments are flushed every 2 s so at most a
  couple of seconds are lost; the transcript is marked `failed`/`ended` by
  the room-UI timeout or the next stop call. Compose restarts the worker.
- **Model download at first start.** ~500 MB from Hugging Face on first boot.
  Pre-warm after deploy (`make transcriber-warm`) so the first meeting does
  not wait.

## Later ideas (not in this plan)

- Summaries and action items with a self-hosted LLM (Ollama) on the same
  host or a GPU box, reading `transcript_segments`.
- Audio recordings via LiveKit Egress (track egress per participant) if
  people want to replay calls.
- Full-text search across transcripts (FTS5).
- Per-user "do not transcribe me" opt-out that drops that user's track.
