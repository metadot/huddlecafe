"""Exercise the recorder with a fake app and no microphone, network or model."""

import asyncio
import threading
import unittest
from unittest.mock import AsyncMock, patch

import httpx

import worker


class ProcessingTests(unittest.IsolatedAsyncioTestCase):
    async def test_transient_http_error_does_not_end_renewal(self):
        responses = [503, 200, 409]

        def respond(request):
            return httpx.Response(responses.pop(0), json={})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond), base_url="http://test") as client:
            with patch("worker.asyncio.sleep", new_callable=AsyncMock) as sleep:
                await worker.renew_processing(client, {})
        self.assertEqual(responses, [])
        self.assertLess(sleep.call_args.args[0], 25, "check for deleted jobs before a new start times out")

    async def test_deletion_releases_worker_without_waiting_for_decode_or_uploading(self):
        decoding = asyncio.Event()
        loop = asyncio.get_running_loop()
        stopped = threading.Event()
        uploads = []

        async def tick(_seconds):
            await decoding.wait()

        def transcribe(_tracks, _duration, _model, cancelled=None):
            loop.call_soon_threadsafe(decoding.set)
            if cancelled is not None and cancelled.wait(2):
                stopped.set()
            return []

        def respond(request):
            if request.headers["content-type"].startswith("multipart"):
                uploads.append(request)
            return httpx.Response(409 if decoding.is_set() else 200, json={})

        track = worker.TrackFile("speaker", "Speaker", None, 0)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond), base_url="http://test") as client:
            with (
                patch("worker.record", return_value=([track], 1)),
                patch("worker.make_replay", side_effect=lambda path, *_: path.touch()),
                patch("worker.transcribe", side_effect=transcribe),
                patch("worker.asyncio.sleep", side_effect=tick),
            ):
                await asyncio.wait_for(worker.handle_job(client, {"id": "test", "lease": "one"}, "", None, None, 0), 3)
        self.assertEqual(len(uploads), 1, "only the initial audio should be uploaded")
        self.assertTrue(await asyncio.to_thread(stopped.wait, 1), "decoder did not receive cancellation")
