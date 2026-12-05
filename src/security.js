import { randomBytes, scrypt as derive, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';

const scrypt = promisify(derive);
const options = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const cookieName = 'sr_furniture_session';
export const sessionMs = 8 * 60 * 60 * 1000;
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('hex');
export const username = z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,50}$/, 'Use 3–50 letters, numbers, dots, dashes or underscores.');
export const password = z.string().min(12, 'Use at least 12 characters.').max(128);
export const areas = ['overview','inventory','movements','sales','stores','transfers'];
export const permissions = z.partialRecord(z.enum(areas), z.enum(['none','read','write']));
export const can = (user, area, level = 'read') => user.role === 'admin'
  || user.permissions[area] === 'write' || (level === 'read' && user.permissions[area] === 'read');

export async function hashPassword(value) {
  const salt = randomBytes(16);
  const key = await scrypt(value, salt, 64, options);
  return salt.toString('hex') + ':' + key.toString('hex');
}
export async function verifyPassword(value, stored) {
  const [salt, key] = (stored ?? '0'.repeat(32) + ':' + '0'.repeat(128)).split(':');
  const actual = await scrypt(value, Buffer.from(salt, 'hex'), 64, options);
  const expected = Buffer.from(key, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected) && Boolean(stored);
}
export function readToken(req) {
  const match = (req.get('cookie') ?? '').match(/(?:^|;\s*)sr_furniture_session=([0-9a-f]{64})(?:;|$)/);
  return match?.[1];
}
export function userInfo(row) {
  const { id, username, name, role, branch_id, branch_name, permissions } = row;
  return { id, username, name, role, branch_id, branch_name, permissions };
}
