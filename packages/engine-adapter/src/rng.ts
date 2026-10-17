import { createHash, randomBytes } from "node:crypto";

/** 32-byte hand seed, hex-encoded so it can be stored and revealed as text. */
export type HandSeed = string;

export function generateSeed(): HandSeed {
  return randomBytes(32).toString("hex");
}

/**
 * Published at hand start, before any card is visible. Binding the hand ID
 * stops a seed from one hand being passed off as another's.
 */
export function seedCommitment(seed: HandSeed, handId: string): string {
  return createHash("sha256").update(`${seed}:${handId}`).digest("hex");
}

export function verifySeedCommitment(seed: HandSeed, handId: string, commitment: string): boolean {
  return seedCommitment(seed, handId) === commitment;
}

/**
 * Deterministic random source in [0, 1) built as SHA-256 in counter mode over
 * the seed. Each 32-byte block yields eight uint32 draws. Plenty for a
 * play-money deck shuffle, and identical across processes for replay.
 */
export function createSeededRandom(seed: HandSeed): () => number {
  if (!/^[0-9a-f]{64}$/.test(seed)) {
    throw new Error("Hand seed must be 32 bytes of lowercase hex");
  }
  const key = Buffer.from(seed, "hex");
  let counter = 0;
  let block = Buffer.alloc(0);
  let offset = 0;

  return () => {
    if (offset >= block.length) {
      const counterBytes = Buffer.alloc(8);
      counterBytes.writeBigUInt64BE(BigInt(counter++));
      block = createHash("sha256").update(key).update(counterBytes).digest();
      offset = 0;
    }
    const value = block.readUInt32BE(offset);
    offset += 4;
    return value / 0x1_0000_0000;
  };
}
