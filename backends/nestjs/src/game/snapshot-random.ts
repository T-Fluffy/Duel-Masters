import { randomBytes } from 'node:crypto';

const mask64 = (1n << 64n) - 1n;
export type SnapshotRandomState = [string, string, string, string];

export class SnapshotRandom {
  private state: [bigint, bigint, bigint, bigint];

  constructor(seedOrState: bigint | SnapshotRandomState = randomBytes(8).readBigUInt64LE()) {
    if (Array.isArray(seedOrState)) {
      if (seedOrState.length !== 4
        || seedOrState.some((word) => !/^[0-9a-f]{16}$/i.test(word))) {
        throw new TypeError('Snapshot random state must contain four 64-bit hexadecimal words.');
      }
      const state = seedOrState.map((word) => BigInt(`0x${word}`));
      this.state = [state[0], state[1], state[2], state[3]];
      if (this.state.every((word) => word === 0n)) {
        throw new TypeError('Snapshot random state cannot be all zero.');
      }
      return;
    }

    let value = seedOrState & mask64;
    const nextSeed = (): bigint => {
      value = (value + 0x9E3779B97F4A7C15n) & mask64;
      return value;
    };
    this.state = [
      this.splitMix64(nextSeed),
      this.splitMix64(nextSeed),
      this.splitMix64(nextSeed),
      this.splitMix64(nextSeed),
    ];
  }

  next(): number {
    return Number(this.nextUInt64() >> 11n) / 2 ** 53;
  }

  captureState(): SnapshotRandomState {
    return this.state.map((word) => word.toString(16).padStart(16, '0')) as SnapshotRandomState;
  }

  private nextUInt64(): bigint {
    const [s0, s1, s2, s3] = this.state;
    const result = (this.rotateLeft((s1 * 5n) & mask64, 7) * 9n) & mask64;
    const t = (s1 << 17n) & mask64;
    this.state[2] = s2 ^ s0;
    this.state[3] = s3 ^ s1;
    this.state[1] = s1 ^ this.state[2];
    this.state[0] = s0 ^ this.state[3];
    this.state[2] ^= t;
    this.state[3] = this.rotateLeft(this.state[3], 45);
    return result;
  }

  private splitMix64(next: () => bigint): bigint {
    let value = next();
    value = ((value ^ (value >> 30n)) * 0xBF58476D1CE4E5B9n) & mask64;
    value = ((value ^ (value >> 27n)) * 0x94D049BB133111EBn) & mask64;
    return (value ^ (value >> 31n)) & mask64;
  }

  private rotateLeft(value: bigint, bits: number): bigint {
    const amount = BigInt(bits);
    return ((value << amount) | (value >> (64n - amount))) & mask64;
  }
}
