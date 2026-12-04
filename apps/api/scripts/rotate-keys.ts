/**
 * Encryption key rotation. Set ENCRYPTION_KEY to the new key and ENCRYPTION_KEY_PREVIOUS to the
 * old one, deploy, then run:  npm run rotate-keys
 * Every stored credential is decrypted (old or new key) and re-encrypted with the new key.
 * Afterwards remove ENCRYPTION_KEY_PREVIOUS. Prints counts only, never values.
 */
import { CryptoService } from '../src/common/crypto.service';
import { PrismaService } from '../src/common/prisma.service';

async function main() {
  const prisma = new PrismaService();
  const crypto = new CryptoService();
  let n = 0;
  for (const c of await prisma.cliniceaConnection.findMany()) {
    if (!c.apiKeyEnc) continue;
    await prisma.cliniceaConnection.update({ where: { tenantId: c.tenantId }, data: { apiKeyEnc: crypto.encrypt(crypto.decrypt(c.apiKeyEnc)) } });
    n++;
  }
  for (const w of await prisma.wafeqConnection.findMany()) {
    if (!w.apiKeyEnc) continue;
    await prisma.wafeqConnection.update({ where: { tenantId: w.tenantId }, data: { apiKeyEnc: crypto.encrypt(crypto.decrypt(w.apiKeyEnc)) } });
    n++;
  }
  console.log(`Re-encrypted ${n} credentials with the current key.`);
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error('Rotation failed:', (e as Error).message);
  process.exit(1);
});
