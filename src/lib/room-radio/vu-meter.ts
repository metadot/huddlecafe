export const VU_MAX_DB = 3;
// A sine with a -18 dBFS peak reads 0 VU. A VU movement responds to
// rectified voltage; the average absolute amplitude of a sine is 2/π of its peak.
const fullDeflection = (2 / Math.PI) * 10 ** ((-18 + VU_MAX_DB) / 20);

/** A read-only tap on the radio's filtered output. Upmix mono the way two speakers do. */
export function createVuMeter(output: AudioNode) {
  const context = output.context;
  const stereo = context.createGain();
  stereo.channelCount = 2;
  stereo.channelCountMode = "explicit";
  stereo.channelInterpretation = "speakers";
  const splitter = context.createChannelSplitter(2);
  output.connect(stereo);
  stereo.connect(splitter);
  const channels = [0, 1].map(index => {
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    splitter.connect(analyser, index);
    return analyser;
  });
  const samples = new Float32Array(channels[0].fftSize);
  const levels = new Float32Array(channels.length);
  return {
    read() {
      channels.forEach((channel, index) => {
        channel.getFloatTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += Math.abs(samples[i]);
        levels[index] = Math.min(1, sum / (samples.length * fullDeflection));
      });
      return levels;
    },
    dispose() {
      output.disconnect(stereo);
      stereo.disconnect();
      splitter.disconnect();
      channels.forEach(channel => channel.disconnect());
    },
  };
}
