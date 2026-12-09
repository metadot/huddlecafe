"use client";

import { createContext, useContext, useRef, useState } from "react";
import type { NoiseSuppressionStatus } from "@/lib/audio/noise-suppression";

export interface VoiceState {
  connected: boolean;
  /** Which office the call is in, so the room list can place you without waiting for a poll. */
  officeId: string | null;
  officeName: string | null;
  /** The workspace that room belongs to, which may not be the one on screen. */
  workspaceName: string | null;
  workspaceSlug: string | null;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenShareEnabled: boolean;
  /**
   * When you raised your hand in this call, or null. The moment rather than a
   * flag, so everything downstream reaches the two-minute limit on its own.
   * See `@/lib/livekit/hands`.
   */
  handRaisedAt: number | null;
  /**
   * What the microphone's noise suppression is doing, written only by the
   * call runtime, which owns the engine (`@/lib/audio/noise-suppression`).
   */
  noiseSuppression: NoiseSuppressionStatus;
}

export interface VoiceControls {
  toggleMicrophone: () => void;
  toggleCamera: () => void;
  toggleScreenShare: () => void;
  /** While sharing: pick another screen to share in its place. */
  switchScreenShare: () => void;
  toggleHand: () => void;
  /** The noise suppression switch in the mic menu. */
  setNoiseSuppression: (on: boolean) => void;
  disconnect: () => void;
}

export const DISCONNECTED_VOICE: VoiceState = {
  connected: false,
  officeId: null,
  officeName: null,
  workspaceName: null,
  workspaceSlug: null,
  micEnabled: false,
  cameraEnabled: false,
  screenShareEnabled: false,
  handRaisedAt: null,
  noiseSuppression: "off",
};

interface VoicePanelContextValue {
  state: VoiceState;
  hasControls: boolean;
  deafened: boolean;
  /** Why the last camera, microphone, or screen share change failed. */
  mediaError: string | null;
  reportMediaError: (message: string | null) => void;
  publishState: (state: VoiceState) => void;
  /** Clears all voice state when the user leaves the room. */
  resetVoice: () => void;
  registerControls: (controls: VoiceControls | null) => void;
  toggleMicrophone: () => void;
  toggleCamera: () => void;
  toggleScreenShare: () => void;
  switchScreenShare: () => void;
  toggleHand: () => void;
  setNoiseSuppression: (on: boolean) => void;
  toggleDeafen: () => void;
  undeafen: () => void;
  disconnect: () => void;
}

const VoicePanelContext = createContext<VoicePanelContextValue | null>(null);

export function VoicePanelProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<VoiceState>(DISCONNECTED_VOICE);
  const [hasControls, setHasControls] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const controlsRef = useRef<VoiceControls | null>(null);

  // The React Compiler memoizes these handlers and the value object, so they
  // keep stable identities for the room's effects without useCallback.
  const publishState = (next: VoiceState) => {
    setState((prev) =>
      prev.connected === next.connected &&
      prev.officeId === next.officeId &&
      prev.officeName === next.officeName &&
      prev.workspaceName === next.workspaceName &&
      prev.workspaceSlug === next.workspaceSlug &&
      prev.micEnabled === next.micEnabled &&
      prev.cameraEnabled === next.cameraEnabled &&
      prev.screenShareEnabled === next.screenShareEnabled &&
      prev.handRaisedAt === next.handRaisedAt &&
      prev.noiseSuppression === next.noiseSuppression
        ? prev
        : next
    );
  };

  // Deafening only makes sense in a room. A reconnect keeps it; leaving clears it.
  const resetVoice = () => {
    setState(DISCONNECTED_VOICE);
    setDeafened(false);
    setMediaError(null);
  };

  const registerControls = (controls: VoiceControls | null) => {
    controlsRef.current = controls;
    setHasControls(Boolean(controls));
  };

  const value: VoicePanelContextValue = {
    state,
    hasControls,
    deafened,
    mediaError,
    reportMediaError: setMediaError,
    publishState,
    resetVoice,
    registerControls,
    toggleMicrophone: () => controlsRef.current?.toggleMicrophone(),
    toggleCamera: () => controlsRef.current?.toggleCamera(),
    toggleScreenShare: () => controlsRef.current?.toggleScreenShare(),
    switchScreenShare: () => controlsRef.current?.switchScreenShare(),
    toggleHand: () => controlsRef.current?.toggleHand(),
    setNoiseSuppression: (on: boolean) => controlsRef.current?.setNoiseSuppression(on),
    toggleDeafen: () => setDeafened((prev) => !prev),
    undeafen: () => setDeafened(false),
    disconnect: () => controlsRef.current?.disconnect(),
  };

  return (
    <VoicePanelContext.Provider value={value}>
      {children}
    </VoicePanelContext.Provider>
  );
}

export function useVoicePanel(): VoicePanelContextValue {
  const context = useContext(VoicePanelContext);
  if (!context) {
    throw new Error("useVoicePanel must be used within a VoicePanelProvider");
  }
  return context;
}
