"""Microphone capture for the Huddle Cafe recording pilot."""

import asyncio
import json
import logging
import os
import tempfile
import threading
import time
import wave
from dataclasses import dataclass
from pathlib import Path

import httpx
from livekit import rtc

from media import RATE, load_model, make_replay, summarize, transcribe

log = logging.getLogger("meeting-recorder")
POLL_SECONDS = 1


@dataclass
class TrackFile:
    speaker_sid: str
    speaker_name: str
    path: Path
    offset: float
    samples: int = 0


class Recorder:
    def __init__(self, room, folder):
        self.room = room
        self.folder = folder
        self.started = time.monotonic()
        self.participants = {}
        self.tasks = {}
        self.open_tracks = set()
        self.tracks = []
        self.empty = asyncio.Event()
        self.failed = asyncio.Event()
        self.recheck = asyncio.Event()
        self.capture_error = None
        room.on("track_published", self.subscribe)
        room.on("track_subscribed", self.start_track)
        room.on("track_unsubscribed", self.stop_track)
        room.on("participant_disconnected", self.participant_left)
        room.on("data_received", self.on_data)
        room.on("reconnecting", self.failed.set)
        room.on("disconnected", lambda _reason: self.failed.set())

    def on_data(self, packet):
        # A server notification wakes the next permission check immediately.
        # Only the authenticated poll decides whether to keep recording.
        if packet.participant is None and packet.topic == "huddlecafe.meeting-recording":
            self.recheck.set()

    def subscribe(self, publication, participant):
        if (
            participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD
            and participant.sid in self.participants
            and publication.source == rtc.TrackSource.SOURCE_MICROPHONE
        ):
            if not publication.subscribed:
                publication.set_subscribed(True)
        elif publication.subscribed:
            publication.set_subscribed(False)

    def allow(self, participants):
        allowed = {entry["participantSid"]: entry["name"] for entry in participants}
        self.participants = allowed
        for participant in self.room.remote_participants.values():
            for publication in participant.track_publications.values():
                self.subscribe(publication, participant)
        for publication_sid, (sid, task) in self.tasks.items():
            if sid not in allowed:
                task.cancel()

    def start_track(self, track, publication, participant):
        if participant.sid not in self.participants or publication.source != rtc.TrackSource.SOURCE_MICROPHONE:
            publication.set_subscribed(False)
            return
        if publication.sid in self.tasks:
            return
        task = asyncio.create_task(self.capture(track, publication, participant.sid, self.participants[participant.sid]))
        self.open_tracks.add(task)
        self.tasks[publication.sid] = (participant.sid, task)
        task.add_done_callback(lambda finished: self.track_ended(publication.sid, finished))

    def track_ended(self, publication_sid, task):
        self.open_tracks.discard(task)
        current = self.tasks.get(publication_sid)
        if current and current[1] is task:
            self.tasks.pop(publication_sid)
        if not task.cancelled() and task.exception():
            self.capture_error = task.exception()
            self.failed.set()

    def stop_track(self, _track, publication, _participant):
        task = self.tasks.pop(publication.sid, None)
        if task:
            task[1].cancel()

    def participant_left(self, participant):
        self.participants.pop(participant.sid, None)
        for sid, task in self.tasks.values():
            if sid == participant.sid:
                task.cancel()
        if not self.has_humans():
            self.empty.set()

    def has_humans(self):
        return any(
            participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_STANDARD
            for participant in self.room.remote_participants.values()
        )

    async def capture(self, track, publication, sid, name):
        stream = rtc.AudioStream.from_track(track=track, sample_rate=RATE, num_channels=1, capacity=32)
        track_file = TrackFile(sid, name, self.folder / f"track-{len(self.tracks)}.wav", time.monotonic() - self.started)
        self.tracks.append(track_file)
        try:
            with wave.open(str(track_file.path), "wb") as destination:
                destination.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
                async for event in stream:
                    if sid not in self.participants:
                        break
                    if not track_file.samples:
                        track_file.offset = time.monotonic() - self.started
                    data = bytes(event.frame.data)
                    destination.writeframesraw(bytes(len(data)) if publication.muted else data)
                    track_file.samples += event.frame.samples_per_channel
        finally:
            await stream.aclose()

    async def finish(self):
        tasks = list(self.open_tracks)
        self.allow([])
        await asyncio.gather(*tasks, return_exceptions=True)
        if self.capture_error:
            raise self.capture_error
        return [track for track in self.tracks if track.samples]


async def command(client, action, **parameters):
    response = await client.post("api/meeting-recordings/worker", json={"action": action, **parameters})
    response.raise_for_status()
    result = response.json()
    # A healthy worker must have reached the app with its own credential.
    if marker := os.getenv("MEETING_RECORDING_HEALTH_FILE"):
        Path(marker).touch()
    return result


async def record(client, job, livekit_url, folder):
    keys = {"id": job["id"], "lease": job["lease"]}
    room = rtc.Room()
    try:
        await asyncio.wait_for(room.connect(
            livekit_url, job["token"], rtc.RoomOptions(auto_subscribe=False),
        ), timeout=9)
        if await asyncio.wait_for(room.sid, timeout=2) != job["roomSid"]:
            raise RuntimeError("Meeting room changed")
        recorder = Recorder(room, folder)
        end = recorder.started + job["maxSeconds"]
        try:
            while time.monotonic() < end and recorder.has_humans() and not recorder.empty.is_set():
                if recorder.failed.is_set():
                    break
                recorder.recheck.clear()
                permission = await command(client, "poll", **keys)
                if permission["stop"]:
                    break
                recorder.allow(permission["participants"])
                waiters = [asyncio.create_task(event.wait()) for event in (recorder.empty, recorder.failed, recorder.recheck)]
                try:
                    await asyncio.wait(waiters, timeout=POLL_SECONDS, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for waiter in waiters:
                        waiter.cancel()
                    await asyncio.gather(*waiters, return_exceptions=True)
        finally:
            duration = min(job["maxSeconds"], time.monotonic() - recorder.started)
            tracks = await recorder.finish()
        if recorder.failed.is_set():
            raise RuntimeError("Recorder disconnected")
        return tracks, duration
    finally:
        await room.disconnect()


async def renew_processing(client, keys):
    # On small CPUs decoding a long meeting can take longer than one lease.
    while True:
        # A deleted job must free the worker before a new start times out (25s).
        await asyncio.sleep(5)
        try:
            await command(client, "processing", **keys)
        except httpx.HTTPStatusError as error:
            if error.response.status_code in (404, 409):
                return
        except httpx.TransportError:
            # A transient network error still leaves time for the next renewal.
            pass


async def save_recording(client, keys, folder, tracks, duration, speech_model, recap_model, recap_port, cancelled):
    audio = folder / "recording.m4a"
    await asyncio.to_thread(make_replay, audio, tracks, duration, cancelled)
    metadata = {
        **keys, "durationMs": round(duration * 1000),
        "captured": sorted({track.speaker_sid for track in tracks}),
    }
    with audio.open("rb") as stream:
        result = await client.post(
            "api/meeting-recordings/worker", timeout=60,
            data={"metadata": json.dumps({**metadata, "phase": "audio", "transcript": None, "recap": None})},
            files={"audio": ("recording.m4a", stream, "audio/mp4")},
        )
    result.raise_for_status()
    log.info("Saved recording %s", keys["id"])

    transcript = None
    recap = None
    try:
        transcript = await asyncio.to_thread(transcribe, tracks, duration, speech_model, cancelled)
    except Exception:
        log.warning("Speech recognition failed for recording %s", keys["id"])
    if transcript and recap_model:
        try:
            speakers = {track.speaker_sid: track.speaker_name for track in tracks}
            recap = await summarize(transcript, speakers, recap_model, recap_port)
        except Exception:
            log.warning("Recap generation failed for recording %s", keys["id"])
    metadata.update(phase="transcript", transcript=transcript, recap=recap)
    result = await client.post(
        "api/meeting-recordings/worker", timeout=60,
        files={"metadata": (None, json.dumps(metadata))},
    )
    result.raise_for_status()


async def handle_job(client, job, livekit_url, speech_model, recap_model, recap_port):
    keys = {"id": job["id"], "lease": job["lease"]}
    try:
        with tempfile.TemporaryDirectory(prefix="huddlecafe-recording-") as temp:
            folder = Path(temp)
            tracks, duration = await record(client, job, livekit_url, folder)
            if not tracks:
                await command(client, "no_audio", **keys)
                return
            await command(client, "processing", **keys)
            cancelled = threading.Event()
            try:
                async with asyncio.TaskGroup() as group:
                    renewal = group.create_task(renew_processing(client, keys))
                    saving = group.create_task(save_recording(
                        client, keys, folder, tracks, duration, speech_model, recap_model, recap_port, cancelled,
                    ))
                    # A lost lease cancels the upload or recap. A completed save ends renewal.
                    _, pending = await asyncio.wait((renewal, saving), return_when=asyncio.FIRST_COMPLETED)
                    for task in pending:
                        task.cancel()
            finally:
                # Cancelling to_thread alone does not stop the encoder or decoder.
                cancelled.set()
    except Exception as error:
        # Error messages from providers can contain tokens or meeting content.
        log.warning("Recording %s failed (%s)", job["id"], type(error).__name__)
        try:
            await command(client, "fail", **keys)
        except httpx.HTTPError:
            pass


async def main():
    app = os.environ["MEETING_RECORDING_APP_URL"].rstrip("/") + "/"
    livekit = os.environ["MEETING_RECORDING_LIVEKIT_URL"]
    secret = os.environ["MEETING_RECORDING_WORKER_SECRET"]
    if len(secret) < 32 or not secret.isascii() or not secret.isprintable() or " " in secret:
        raise ValueError("Set a dedicated recording secret of at least 32 printable ASCII characters without spaces")
    model = load_model(Path(os.environ["MEETING_WHISPER_MODEL"]))
    recap_model = os.getenv("MEETING_RECAP_MODEL")
    recap_port = int(os.getenv("MEETING_RECAP_PORT", "11434"))
    async with httpx.AsyncClient(
        base_url=app, timeout=3.0, headers={"Authorization": f"Bearer {secret}"}, trust_env=False,
    ) as client:
        while True:
            try:
                job = (await command(client, "claim"))["recording"]
                if job:
                    log.info("Claimed recording %s", job["id"])
                    await handle_job(client, job, livekit, model, recap_model, recap_port)
            except (httpx.HTTPError, ValueError, KeyError) as error:
                log.warning("Meeting recorder unavailable (%s)", type(error).__name__)
                await asyncio.sleep(4)
            await asyncio.sleep(POLL_SECONDS)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("livekit").setLevel(logging.ERROR)
    asyncio.run(main())
