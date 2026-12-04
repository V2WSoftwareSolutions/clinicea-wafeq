import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'crypto';
import { v5 as uuidv5 } from 'uuid';
import { env } from './env';

const IDEMPOTENCY_NAMESPACE = '6f1c2f4e-3b1a-4c55-9d0e-2a7b9c0d4e11';

/**
 * AES-256-GCM for API credentials at rest. Format: v1.<iv>.<tag>.<ciphertext> (base64url).
 * The key comes from the environment (or a KMS in production) and never touches the database.
 */
@Injectable()
export class CryptoService {
  private key() {
    return Buffer.from(env().ENCRYPTION_KEY, 'base64');
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
  }

  decrypt(payload: string): string {
    const [v, iv, tag, ct] = payload.split('.');
    if (v !== 'v1') throw new Error('Unsupported ciphertext version');
    const prev = env().ENCRYPTION_KEY_PREVIOUS;
    const keys = [this.key(), ...(prev ? [Buffer.from(prev, 'base64')] : [])];
    let last: unknown;
    for (const k of keys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(tag, 'base64url'));
        return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
      } catch (e) {
        last = e; // GCM auth failure: wrong key, try the previous one
      }
    }
    throw last;
  }

  sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  randomToken(bytes = 32): string {
    return randomBytes(bytes).toString('base64url');
  }

  safeEqualHex(a: string, b: string): boolean {
    const ab = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return ab.length === bb.length && timingSafeEqual(ab, bb);
  }

  /** Deterministic UUID v4-shaped key for Wafeq's X-Wafeq-Idempotency-Key (Wafeq requires UUID v4 format). */
  idempotencyKey(...parts: string[]): string {
    const u = uuidv5(parts.join('|'), IDEMPOTENCY_NAMESPACE);
    // Force version nibble to 4 and RFC 4122 variant so Wafeq's UUID v4 validation accepts it.
    const chars = u.split('');
    chars[14] = '4';
    chars[19] = ['8', '9', 'a', 'b'][parseInt(chars[19], 16) % 4];
    return chars.join('');
  }
}
