import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config, isAllowedOrigin } from '../config.js';
import { db } from '../db/pool.js';
import { HttpError } from '../utils/http.js';

/**
 * Ma trận quyền (RBAC)
 *  admin     – Tộc trưởng : toàn quyền, quản lý tài khoản
 *  secretary – Thư ký     : thêm/sửa/xóa thành viên & quan hệ, duyệt đề xuất
 *  member    – Thành viên : xem cây, gửi đề xuất chỉnh sửa trong phạm vi nhánh của mình
 */
export const PERMISSIONS = {
  'tree:read': ['admin', 'secretary', 'member'],
  'member:write': ['admin', 'secretary'],
  'suggestion:create': ['admin', 'secretary', 'member'],
  'suggestion:review': ['admin', 'secretary'],
  'branch:write': ['admin', 'secretary'],
  'user:manage': ['admin'],
  'backup:download': ['admin', 'secretary'],
  'backup:restore': ['admin'],
};

export const can = (user, perm) => !!user && PERMISSIONS[perm]?.includes(user.role);

export const SESSION_COOKIE = 'giapha_session';
export const sessionCookieOptions = { httpOnly: true, secure: config.isProd, sameSite: 'lax', path: '/api' };

const hashToken = (value) => createHash('sha256').update(value).digest('hex');

export async function revokeSession({ hash, expiresAt }) {
  await db.q(
    `INSERT INTO revoked_sessions (token_hash, expires_at) VALUES ($1, to_timestamp($2)) ON CONFLICT DO NOTHING`,
    [hash, expiresAt],
  );
  await db.q('DELETE FROM revoked_sessions WHERE expires_at <= now()');
}

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, authVersion: user.authVersion },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn, jwtid: randomUUID(), algorithm: 'HS256' },
  );
}

/** Gắn req.user nếu có Bearer token hợp lệ (không bắt buộc) */
export async function authOptional(req, _res, next) {
  const bearer = req.headers.authorization;
  const cookie = req.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  const raw = bearer?.startsWith('Bearer ') ? bearer.slice(7) : cookie;
  if (!raw) return next();

  if (raw === cookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('Origin');
    if (req.get('Sec-Fetch-Site') === 'cross-site' || !origin || !isAllowedOrigin(origin)) {
      throw new HttpError(403, 'Nguồn yêu cầu không hợp lệ');
    }
  }

  let token;
  try {
    token = jwt.verify(raw, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return next();
  }
  if (!Number.isInteger(token.sub) || !Number.isInteger(token.authVersion) || !Number.isInteger(token.exp)) return next();

  const hash = hashToken(raw);
  const user = await db.one(
    `SELECT id, role, member_id, display_name, auth_version FROM users WHERE id = $1 AND is_active
      AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE token_hash = $2)`,
    [token.sub, hash],
  );
  if (user?.authVersion === token.authVersion) {
    req.user = user;
    req.session = { hash, expiresAt: token.exp };
  }
  next();
}

export function requireAuth(req, _res, next) {
  if (!req.user) throw new HttpError(401, 'Vui lòng đăng nhập');
  next();
}

export const requirePerm = (perm) => (req, _res, next) => {
  if (!req.user) throw new HttpError(401, 'Vui lòng đăng nhập');
  if (!can(req.user, perm)) throw new HttpError(403, 'Bạn không có quyền thực hiện thao tác này');
  next();
};

/** Quyền đọc cây: công khai hoặc chỉ thành viên đăng nhập (READ_ACCESS) */
export function requireRead(req, _res, next) {
  if (config.readAccess === 'public') return next();
  if (!req.user) throw new HttpError(401, 'Gia phả chỉ dành cho thành viên – vui lòng đăng nhập');
  next();
}
