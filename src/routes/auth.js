import { Router } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/pool.js';
import { requireAuth, signToken, revokeSession, SESSION_COOKIE, sessionCookieOptions, PERMISSIONS } from '../middleware/auth.js';
import { HttpError } from '../utils/http.js';

const r = Router();
r.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  role: u.role,
  memberId: u.memberId,
  calendarToken: u.calendarToken,
  permissions: Object.entries(PERMISSIONS).filter(([, roles]) => roles.includes(u.role)).map(([p]) => p),
});

/**
 * Chống dò mật khẩu: đếm lần đăng nhập SAI trong cửa sổ 15 phút.
 *  - cùng IP + tên đăng nhập: tối đa 5 lần
 *  - cùng IP (mọi tên đăng nhập): tối đa 20 lần
 * Lưu trong bộ nhớ – đủ cho 1 instance trên Railway; nhiều instance thì chuyển sang Redis.
 */
const WINDOW_MS = 15 * 60 * 1000;
const LIMITS = { pair: 5, ip: 20 };
const failures = new Map(); // key -> { count, resetAt }
const hit = (key) => {
  const now = Date.now();
  const e = failures.get(key);
  if (!e || e.resetAt <= now) failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
  else e.count += 1;
};
const blockedFor = (key, max) => {
  const e = failures.get(key);
  return e && e.resetAt > Date.now() && e.count >= max ? e.resetAt - Date.now() : 0;
};
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of failures) if (e.resetAt <= now) failures.delete(k);
}, 60_000).unref();

// POST /api/auth/login { username, password }
r.post('/login', async (req, res) => {
  const { username, password, remember, session } = z.object({
    username: z.string().min(1).max(100), password: z.string().min(1).max(200),
    remember: z.boolean().optional(), session: z.literal('cookie').optional(),
  }).parse(req.body);
  const ipKey = `ip:${req.ip}`;
  const pairKey = `pair:${req.ip}:${username.toLowerCase()}`;
  const wait = Math.max(blockedFor(pairKey, LIMITS.pair), blockedFor(ipKey, LIMITS.ip));
  if (wait) {
    res.setHeader('Retry-After', Math.ceil(wait / 1000));
    throw new HttpError(429, `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${Math.ceil(wait / 60000)} phút.`);
  }
  const u = await db.one(`SELECT * FROM users WHERE username = $1 AND is_active`, [username]);
  if (!u || !(await bcrypt.compare(password, u.passwordHash))) {
    hit(pairKey);
    hit(ipKey);
    throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu');
  }
  failures.delete(pairKey);
  await db.q(`UPDATE users SET last_login_at = now() WHERE id = $1`, [u.id]);
  const token = signToken(u);
  if (session === 'cookie') {
    const options = remember ? { ...sessionCookieOptions, expires: new Date(jwt.decode(token).exp * 1000) } : sessionCookieOptions;
    res.cookie(SESSION_COOKIE, token, options);
    return res.json({ user: publicUser(u) });
  }
  res.json({ token, user: publicUser(u) });
});

r.post('/logout', async (req, res) => {
  if (req.session) await revokeSession(req.session);
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions).status(204).end();
});

r.post('/calendar-token', requireAuth, async (req, res) => {
  const user = await db.one(
    'UPDATE users SET calendar_token = gen_random_uuid() WHERE id = $1 AND is_active AND auth_version = $2 RETURNING calendar_token',
    [req.user.id, req.user.authVersion],
  );
  if (!user) throw new HttpError(401, 'Phiên đăng nhập không còn hiệu lực');
  res.json(user);
});

// GET /api/auth/me
r.get('/me', requireAuth, async (req, res) => {
  const u = await db.one(`SELECT * FROM users WHERE id = $1 AND is_active`, [req.user.id]);
  if (!u) throw new HttpError(401, 'Tài khoản không còn hiệu lực');
  res.json({ user: publicUser(u) });
});

// PATCH /api/auth/password { currentPassword, newPassword } – tự đổi mật khẩu
r.patch('/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = z
    .object({ currentPassword: z.string().min(1), newPassword: z.string().min(8, 'Mật khẩu mới tối thiểu 8 ký tự').max(200) })
    .parse(req.body);
  const u = await db.one(`SELECT * FROM users WHERE id = $1 AND is_active`, [req.user.id]);
  if (!u || !(await bcrypt.compare(currentPassword, u.passwordHash))) throw new HttpError(400, 'Mật khẩu hiện tại không đúng');
  const updated = await db.one(
    `UPDATE users SET password_hash = $1, auth_version = auth_version + 1
      WHERE id = $2 AND auth_version = $3 AND is_active RETURNING id`,
    [await bcrypt.hash(newPassword, 10), u.id, req.user.authVersion],
  );
  if (!updated) throw new HttpError(401, 'Phiên đăng nhập không còn hiệu lực');
  res.json({ ok: true });
});

export default r;
