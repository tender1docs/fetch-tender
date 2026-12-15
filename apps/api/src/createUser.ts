// Creates a user, or resets the password of an existing one: npm run user -- email [admin|member]
import { randomBytes } from 'node:crypto';
import { config, connectDb, disconnectDb, User } from '@tender/core';
import { hashPassword, passwordSchema } from './auth';

const [email, role = 'member'] = process.argv.slice(2);
if (!(email === 'admin' || email?.includes('@')) || !['admin', 'member'].includes(role)) {
  console.error('usage: npm run user -- admin|email@example.com [admin|member]');
  process.exit(1);
}
// Taken from the environment or generated, so it never lands in shell history.
const password = passwordSchema.parse(process.env.TENDER_PASSWORD || randomBytes(12).toString('base64url'));
await connectDb(config.MONGO_URL);
await User.updateOne(
  { email: email.toLowerCase() },
  { $set: { role, passwordHash: await hashPassword(password), enabled: true }, $inc: { tokenVersion: 1 } },
  { upsert: true },
);
console.log(`${role} ${email} is ready.`);
if (!process.env.TENDER_PASSWORD) console.log(`Password (shown once): ${password}`);
await disconnectDb();
