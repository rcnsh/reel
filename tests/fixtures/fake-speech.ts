export function fakeSpeech(text: string): string {
  const SR = 24000, words = text.split(' '), chars: string[] = [], starts: number[] = [], ends: number[] = [];
  const pcm = new Int16Array(Math.round((0.1 + words.length * 0.35) * SR));
  words.forEach((w, i) => {
    const t0 = 0.1 + i * 0.35;
    for (let n = Math.round(t0 * SR); n < Math.round((t0 + 0.25) * SR); n++) pcm[n] = Math.round(8000 * Math.sin((2 * Math.PI * 220 * n) / SR));
    if (i) { chars.push(' '); starts.push(t0 - 0.1); ends.push(t0); }
    [...w].forEach((c, j) => { chars.push(c); starts.push(t0 + (0.25 * j) / w.length); ends.push(t0 + (0.25 * (j + 1)) / w.length); });
  });
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.byteLength, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.byteLength, 40);
  const audio = Buffer.concat([head, Buffer.from(pcm.buffer)]).toString('base64');
  return JSON.stringify({ audio_base64: audio, alignment: { characters: chars, character_start_times_seconds: starts, character_end_times_seconds: ends } });
}
