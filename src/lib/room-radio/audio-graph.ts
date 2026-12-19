import { primeChatSounds, sharedAudioContext } from "@/lib/audio/chat-sounds";
import { activeCurve, EQ_FREQUENCIES, type Equalizer } from "./player-settings";
import { createVuMeter } from "./vu-meter";

export const SPECTRUM_BANDS = 24;

/** One output path per radio element. Both the speakers and the meters get the filtered signal. */
export function createRadioGraph(audio: HTMLAudioElement, initial: Equalizer, deviceVolume: boolean,
  onUnavailable: () => void, onInterruption: (interrupted: boolean) => void) {
  const context = sharedAudioContext();
  if (!context) return null;

  const preamp = context.createGain();
  const filters = EQ_FREQUENCIES.map((hz, index) => {
    const filter = context.createBiquadFilter();
    filter.type = index === 0 ? "lowshelf" : index === EQ_FREQUENCIES.length - 1 ? "highshelf" : "peaking";
    filter.frequency.value = Math.min(hz, context.sampleRate / 2 - 1);
    filter.Q.value = Math.SQRT2; // one octave between adjacent band centres
    return filter;
  });
  const analyser = context.createAnalyser();
  analyser.fftSize = 4096;
  analyser.minDecibels = -90;
  analyser.maxDecibels = -20;
  analyser.smoothingTimeConstant = 0.65;
  const bins = new Uint8Array(analyser.frequencyBinCount);
  const levels = new Uint8Array(SPECTRUM_BANDS);
  const hzPerBin = context.sampleRate / analyser.fftSize;
  const upperHz = Math.min(16_000, context.sampleRate / 2);
  const edges = Array.from({ length: SPECTRUM_BANDS + 1 }, (_, i) =>
    Math.min(bins.length, Math.ceil(50 * (upperHz / 50) ** (i / SPECTRUM_BANDS) / hzPerBin)));

  const setGain = (param: AudioParam, value: number, immediate: boolean) => {
    if (immediate) param.value = value;
    else param.setTargetAtTime(value, context.currentTime, 0.015);
  };
  const apply = (eq: Equalizer, immediate = false) => {
    const { bands, preamp: preampDb } = activeCurve(eq, deviceVolume ? null : audio.volume);
    setGain(preamp.gain, eq.enabled ? 10 ** (preampDb / 20) : 1, immediate);
    filters.forEach((filter, i) => setGain(filter.gain, eq.enabled ? bands[i] : 0, immediate));
  };
  apply(initial, true);
  const nodes = [preamp, ...filters, analyser];
  nodes.forEach((node, i) => node.connect(nodes[i + 1] ?? context.destination));

  let source: MediaElementAudioSourceNode | undefined;
  let unavailable = false;
  const onContextState = () => {
    // Before routing, the element can still play natively on a suspended context.
    // After routing, the speakers depend on this context until the element is released.
    if (source) onInterruption(context.state !== "running");
    if (context.state !== "running") return primeChatSounds();
    if (source || unavailable) return;
    try {
      source = context.createMediaElementSource(audio);
      source.connect(preamp);
    } catch {
      unavailable = true;
      source?.connect(context.destination);
      onUnavailable();
    }
  };
  context.addEventListener("statechange", onContextState);
  onContextState();

  let vuMeter: ReturnType<typeof createVuMeter> | undefined;
  const releaseVuMeter = () => {
    vuMeter?.dispose();
    vuMeter = undefined;
  };
  return {
    setEqualizer: apply,
    resumeOutput() {
      if (source && context.state !== "running") void context.resume().catch(() => {});
    },
    readVuLevels() {
      if (!source || unavailable || context.state !== "running") return null;
      vuMeter ??= createVuMeter(analyser);
      return vuMeter.read();
    },
    releaseVuMeter,
    readSpectrum() {
      if (!source || unavailable || context.state !== "running") return null;
      analyser.getByteFrequencyData(bins);
      for (let band = 0; band < levels.length; band++) {
        let peak = bins[edges[band]] ?? 0;
        for (let bin = edges[band] + 1; bin < edges[band + 1]; bin++) {
          peak = Math.max(peak, bins[bin]);
        }
        levels[band] = peak;
      }
      return levels;
    },
    dispose() {
      context.removeEventListener("statechange", onContextState);
      releaseVuMeter();
      source?.disconnect();
      nodes.forEach(node => node.disconnect());
    },
  };
}
