"use client";

import { useEffect, useState } from "react";
import { useLocalParticipant } from "@livekit/components-react";

import { createMutedSpeechDetector } from "@/lib/voice/muted-speech";

const SAMPLE_MS = 100;

/**
 * Whether you are talking into a muted microphone (helpdesk-1960).
 *
 * It listens only to a capture the call already holds: once a microphone has
 * been used in a call, muting silences what is sent but keeps the device open,
 * so a copy of that capture can be measured here, on this device, and nothing
 * new is opened or sent. With no microphone yet (joined muted and never
 * unmuted), or while deafened, it does not listen at all.
 */
export function useTalkingWhileMuted(deafened: boolean): boolean {
  const { isMicrophoneEnabled, microphoneTrack } = useLocalParticipant();
  // The raw capture. With noise suppression on, `mediaStreamTrack` is the
  // processor's output, which goes silent while muted; LiveKit keeps the
  // capture itself in `mediaStream`.
  const track = microphoneTrack?.track;
  const source = track?.mediaStream?.getAudioTracks()[0] ?? track?.mediaStreamTrack;
  const listen = !isMicrophoneEnabled && !deafened && !!source;
  const [talking, setTalking] = useState(false);

  useEffect(() => {
    if (!listen || !source || source.readyState !== "live" || typeof AudioContext === "undefined") return;
    // Muting turns the call's own track off; a copy has its own switch.
    const copy = source.clone();
    copy.enabled = true;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(new MediaStream([copy])).connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    const detector = createMutedSpeechDetector({ onChange: setTalking });
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (const value of data) sum += value * value;
      detector.sample(Math.sqrt(sum / data.length), performance.now());
    }, SAMPLE_MS);
    // A context made outside a click can start suspended (Safari): the next
    // click or key press starts it.
    const resume = () => void context.resume().catch(() => {});
    resume();
    const gesture = { capture: true, once: true } as const;
    window.addEventListener("pointerdown", resume, gesture);
    window.addEventListener("keydown", resume, gesture);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pointerdown", resume, gesture);
      window.removeEventListener("keydown", resume, gesture);
      copy.stop();
      void context.close().catch(() => {});
      setTalking(false);
    };
  }, [listen, source]);

  return listen && talking;
}
