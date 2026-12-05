import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { loader } from "./support/source-loader.mjs";

test("microphone recovery describes an explicit next action and keeps listening available", () => {
  const load = loader({});
  const { describeMediaError } = load("src/lib/voice/media-errors.ts");
  const { MicrophoneRecovery } = load("src/components/office/microphone-recovery.tsx");
  for (const name of ["NotAllowedError", "NotFoundError", "NotReadableError"]) {
    const message = describeMediaError("microphone", { name });
    const html = renderToStaticMarkup(MicrophoneRecovery({ message }));
    assert.match(html, /Unmute/); assert.match(html, /keep listening/); assert.ok(!html.includes("<button"));
  }
  assert.equal(MicrophoneRecovery({ message: describeMediaError("camera", { name: "NotAllowedError" }) }), null);
});
