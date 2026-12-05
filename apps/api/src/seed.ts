/* Creates the first Super Admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD. Safe to run again.
 * Dev: npm run seed (ts-node). Docker / built app: npm run seed:prod (node dist/seed.js). */
import 'dotenv/config';
import * as bcrypt from 'bcryptjs';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from './generated/prisma/client';

async function main() {
  const email = process.env.SEED_ADMIN_EMAIL?.toLowerCase().trim();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password || password.length < 10) throw new Error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (10+ characters)');
  const prisma = new PrismaClient({ adapter: new PrismaMariaDb((process.env.DATABASE_URL ?? '').replace(/^mysql:/, 'mariadb:')) });
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`Super Admin ${email} already exists`);
  } else {
    await prisma.user.create({ data: { email, name: 'Super Admin', isSuperAdmin: true, passwordHash: await bcrypt.hash(password, 12) } });
    console.log(`Created Super Admin ${email}`);
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
