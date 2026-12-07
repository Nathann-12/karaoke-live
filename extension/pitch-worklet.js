// AudioWorkletProcessor wrapping StereoPitchShifter for real-time transpose in both Live and Studio.
// Loads pitch-shifter.js before registering processor via AudioWorklet.addModule (loaded in order).
class KaraokePitchWorklet extends AudioWorkletProcessor {
  constructor({ processorOptions } = {}) {
    super();
    this.shifter = new globalThis.KaraokePitchShifter.StereoPitchShifter();
    const initial = Number(processorOptions?.semitones) || 0;
    if (initial !== 0) this.shifter.setSemitones(initial);
    this.port.onmessage = ({ data }) => {
      if (data?.type === 'transpose') {
        this.shifter.setSemitones(data.semitones);
      } else if (data?.type === 'reset') {
        this.shifter.reset();
      }
    };
  }

  process([input], [output]) {
    if (!input?.length || !output?.length) return true;
    const inL = input[0];
    const inR = input[1] || inL;
    const outL = output[0];
    const outR = output[1] || outL;
    this.shifter.process(inL, inR, outL, outR);
    return true;
  }
}

registerProcessor('karaoke-pitch-shifter', KaraokePitchWorklet);
