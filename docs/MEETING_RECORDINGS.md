# Meeting recording pilot

Recording is off by default. You can enable it in **one workspace**. In a call, a workspace owner, admin or the tenant of a personal room can select **Record meeting** beside **Chat** in the room toolbar. **Meeting name** starts with the room name selected. Keep it or type a new name, then select **Start audio recording**. On small screens, tap **Show room controls** first. **Stop recording** stays visible even when the toolbar folds. Only microphone audio is recorded. Video, shared screens and radio are excluded.

Everyone in the call sees an indicator, including people who join later. There is no individual approval prompt. Tell participants before starting. Anyone in the call can stop capture, and it ends when the room empties or after one hour. The install handles one recording at a time, including transcription.

After **Stop recording**, the toolbar shows the recording status. Select **Listen to recording** as soon as the audio is ready, then press Play. The transcript appears on the same page as soon as it finishes, without interrupting playback. Select a timestamp to jump to that point. If no microphone sent audio, the menu shows **No audio recorded**. Unmute before speaking and try again.

Select **Recording history** in the recording menu or **Meeting recordings** (the waveform below Messages) in the workspace rail. The history shows which recordings are ready to play, still being saved or unavailable. Attendees who still have workspace access can listen, including those who stayed muted. Access expires seven days after recording started. Start and expiry times use your browser’s time zone.

The person who started the recording and workspace admins who attended can **Rename** or **Delete** it in history or on the replay page. Renaming changes the name for everyone. Confirming deletion removes the recording, transcript and optional recap for everyone. Deleting the room or workspace also removes its recordings. SQLite backups can retain deleted recordings for longer.

## Prepare the recorder

The optional [Compose overlay](../docker-compose.recording.yml) builds a separate Python worker from this checkout. No Python installation on the host is needed. The worker uses a local faster-whisper model, connects to LiveKit as a hidden subscriber and gets a short-lived token from the app. It has no LiveKit API secret, database access or published ports.

Download a model once on the Docker host. For example, run this outside the checkout to get Whisper Small. It needs about 490 MB of disk space.

```sh
mkdir -p whisper-small
for file in config.json model.bin tokenizer.json vocabulary.txt; do
  curl -fL --retry 3 -o "whisper-small/$file" \
    "https://huggingface.co/Systran/faster-whisper-small/resolve/536b0662742c02347bc0e980a01041f333bce120/$file" || exit 1
done
echo '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671  whisper-small/model.bin' | shasum -a 256 -c -
```

Give the container user (UID 65532) read access to the files and search access to the model directory. Compose mounts this directory read-only. During a call, the worker uses temporary memory-backed storage for microphone tracks, roughly 115 MB per continuously publishing microphone per hour, in addition to the model and working memory. Check available memory before longer meetings. The app accepts up to 24 MiB of encoded audio per meeting.

Set these in `.env.production` for a source install or `.env.local` for development. Use the workspace **ID**, which can differ from its URL slug. Generate a fresh secret with `openssl rand -hex 32`. Keep it separate from other credentials.

```dotenv
MEETING_RECORDING_WORKSPACE_ID=dev-workspace
MEETING_RECORDING_WORKER_SECRET=
MEETING_WHISPER_MODEL=/absolute/path/to/whisper-small
```

## Source deployment

Use the [manual install](MANUAL-INSTALL.md) procedure with both Compose files. Run these commands from the checkout after configuring the app and making a backup. This overlay is for source installs and is not part of the installer release bundle.

```sh
docker compose --env-file .env.production -f docker-compose.production.yml \
  -f docker-compose.recording.yml up -d --build --wait
```

The worker uses the internal app and LiveKit services. The worker must also be able to reach the media addresses LiveKit advertises. If the server cannot reach its own public address, check the LiveKit network configuration and test a real recording on that network. Include the overlay when restarting or updating the stack.

## Development

Run `make dev` with the settings above. On Docker Desktop use a second terminal for the worker. Match the port to the running Next.js app. The LiveKit override also works when another checkout owns the local development container.

```sh
MEETING_RECORDING_APP_URL=http://host.docker.internal:3000 \
MEETING_RECORDING_LIVEKIT_URL=ws://host.docker.internal:7880 \
node scripts/dev.mjs compose -f docker-compose.yml -f docker-compose.recording.yml \
  up -d --build --wait recorder
```

On Linux with loopback-only development services, you can instead run the worker directly with Python 3.12 or 3.13. Export the secret and model path in the worker shell, then run the following.

```sh
python3 -m venv meeting-recorder/.venv
meeting-recorder/.venv/bin/pip install -r meeting-recorder/requirements.txt
MEETING_RECORDING_APP_URL=http://127.0.0.1:3000 \
MEETING_RECORDING_LIVEKIT_URL=ws://127.0.0.1:7880 \
meeting-recorder/.venv/bin/python meeting-recorder/worker.py
```

A worker running directly on the host can use a local Ollama model for optional summaries. Set `MEETING_RECAP_MODEL` and, if needed, `MEETING_RECAP_PORT` (default 11434). The request stays on the worker's loopback interface. Review any generated decisions and action items against the linked transcript timestamps. A failed recap leaves the replay and transcript available.

## Verify and stop

The recorder health check confirms that the model loaded and the app recently accepted the worker credential. To check audio, start a short test with two browsers. Have the second caller join after recording starts, verify the indicator, speak in both browsers and stop from the second browser. Check both speakers and playback in **Meeting recordings**. A member who missed the call should see neither the recording nor its transcript.

With the worker dependencies installed, run `meeting-recorder/.venv/bin/python -m unittest discover -s meeting-recorder` to test lease renewal and cancellation without a model or a running app.

For the automated development check, use a fresh seeded workspace with nobody else connected. Place two short, distinct synthetic speech samples named `admin.wav` and `alex.wav` in a directory outside the checkout. Chromium loops them as fake microphones. With the app and worker running, run the following.

```sh
RECORDING_TEST_WAV_DIR=/absolute/path/to/samples pnpm exec playwright test e2e/meeting-recording.spec.ts
```

If the worker is unhealthy, check its logs, the mounted model files, the secret and the app URL. A queued recording fails after 25 seconds without a worker. Speech recognition runs after capture and can take longer than the call. If transcription fails, the replay is still saved.

To disable recording, stop the `recorder` service with the same Compose files, clear the three settings, and recreate the app without the overlay. Existing links keep working for eligible attendees until expiry. In development, stop the recorder before `make down` and restart Next.js after changing the settings.
