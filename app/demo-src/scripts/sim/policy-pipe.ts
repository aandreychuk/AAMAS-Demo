import { readSync, writeSync } from 'node:fs';

// In neural runs stage18_neural.py owns the binary pipes. One request per
// tick, only active agents, little-endian int32 observations then chat IDs.
export function neuralScores(tokens: Int32Array, chat: Int32Array, scores: Float32Array) {
  for (const input of [tokens, chat]) {
    const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    for (let sent = 0; sent < bytes.length;) {
      const n = writeSync(1, bytes, sent, bytes.length - sent);
      if (!n) throw new Error('Policy request pipe closed');
      sent += n;
    }
  }
  const out = new Uint8Array(scores.buffer, scores.byteOffset, scores.byteLength);
  for (let read = 0; read < out.length;) {
    const n = readSync(0, out, read, out.length - read, null);
    if (!n) throw new Error('Policy response pipe closed');
    read += n;
  }
  for (let i = 0; i < scores.length; i += 5) {
    let sum = 0;
    for (let j = i; j < i + 5; j++) {
      if (!(scores[j] >= 0 && scores[j] <= 1)) throw new Error('Invalid policy probability');
      sum += scores[j];
    }
    if (Math.abs(sum - 1) > 1e-4) throw new Error('Invalid policy distribution');
  }
}
