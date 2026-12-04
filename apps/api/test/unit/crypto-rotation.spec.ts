process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'mysql://x:x@127.0.0.1/x';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'unit-secret-'.padEnd(40, 'x');

import { CryptoService } from '../../src/common/crypto.service';
import { resetEnvCache } from '../../src/common/env';

describe('encryption key rotation', () => {
  afterEach(() => {
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
    resetEnvCache();
  });

  it('values encrypted with the previous key still decrypt; new values use the new key', () => {
    const c = new CryptoService();
    const oldCipher = c.encrypt('wafeq-key-123');
    process.env.ENCRYPTION_KEY_PREVIOUS = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 2).toString('base64');
    resetEnvCache();
    expect(c.decrypt(oldCipher)).toBe('wafeq-key-123');
    const fresh = c.encrypt('wafeq-key-123');
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    resetEnvCache();
    expect(c.decrypt(fresh)).toBe('wafeq-key-123');
    expect(() => c.decrypt(oldCipher)).toThrow(); // old key retired: old ciphertext no longer readable
  });

  it('a tampered value is rejected', () => {
    const c = new CryptoService();
    const v = c.encrypt('secret').split('.');
    v[3] = Buffer.from('tampered!').toString('base64url');
    expect(() => c.decrypt(v.join('.'))).toThrow();
  });
});
