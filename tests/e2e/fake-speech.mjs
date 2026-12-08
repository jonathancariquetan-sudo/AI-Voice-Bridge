// Generates a looping, speech-like test signal for Chromium's fake microphone
// (--use-file-for-fake-audio-capture). Each 2.6 s cycle: 0.3 s silence,
// 0.9 s voiced segment (harmonic source with vibrato and syllable-rate
// amplitude modulation, so noise suppression does not treat it as stationary
// noise), then 1.4 s silence, which the app's endpointing must detect.
import { writeFileSync } from "node:fs";

export function speechLikeWav(path, { rate = 48000, cycles = 1, voicedSeconds = 0.9, leadSilence = 0.3, tailSilence = 1.4 } = {}) {
  const cycle = Math.round((leadSilence + voicedSeconds + tailSilence) * rate);
  const total = cycle * cycles;
  const pcm = Buffer.alloc(total * 2);
  let phase = 0, seed = 12345;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < total; i++) {
    const t = (i % cycle) / rate;
    let v = noise() * 0.002; // faint background floor
    if (t >= leadSilence && t < leadSilence + voicedSeconds) {
      const local = t - leadSilence;
      const f0 = 140 + 25 * Math.sin(2 * Math.PI * 5 * local);
      phase += 2 * Math.PI * f0 / rate;
      const envelope = Math.min(1, local / 0.03, (voicedSeconds - local) / 0.03) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * local) ** 2);
      let s = 0;
      for (let h = 1; h <= 8; h++) s += Math.sin(h * phase) / h * (h === 3 || h === 4 ? 1.6 : 1);
      v += 0.22 * envelope * s + noise() * 0.02 * envelope;
    }
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([header, pcm]));
  return path;
}
