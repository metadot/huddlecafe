/** The existing media-error message supplies the actual cause; recovery never retries capture. */
export function MicrophoneRecovery({ message }: { message: string }) {
  if (!message.includes("microphone")) return null;
  return <p className="mt-2 text-base">After fixing it, choose Unmute to try again. You can keep listening with your microphone off.</p>;
}
