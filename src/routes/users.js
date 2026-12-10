import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/pool.js';
import { requirePerm } from '../middleware/auth.js';
import { HttpError, intParam } from '../utils/http.js';

const r = Router();
r.use(requirePerm('user:manage'));

const COLS = `u.id, u.username, u.display_name, u.role, u.member_id, u.is_active, u.last_login_at, u.created_at, m.full_name AS member_name`;

r.get('/', async (_req, res) => {
  res.json(await db.q(`SELECT ${COLS} FROM users u LEFT JOIN members m ON m.id = u.member_id WHERE u.deleted_at IS NULL ORDER BY u.role, u.username`));
});

const schema = z.object({
  username: z.string().trim().min(3).max(50),
  password: z.string().min(8).max(200),
  displayName: z.string().trim().min(1).max(200),
  role: z.enum(['admin', 'secretary', 'member']).default('member'),
  memberId: z.number().int().nullish(),
  isActive: z.boolean().default(true),
});

r.post('/', async (req, res) => {
  const b = schema.parse(req.body);
  const row = await db.one(
    `INSERT INTO users (username, password_hash, display_name, role, member_id, is_active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [b.username, await bcrypt.hash(b.password, 10), b.displayName, b.role, b.memberId ?? null, b.isActive],
  );
  res.status(201).json(row);
});

r.patch('/:id', async (req, res) => {
  const id = intParam(req.params.id);
  const b = schema.partial().extend({
    role: z.enum(['admin', 'secretary', 'member']).optional(),
    isActive: z.boolean().optional(),
  }).parse(req.body);
  if (id === req.user.id && (b.role && b.role !== 'admin' || b.isActive === false))
    throw new HttpError(400, 'Không thể tự hạ quyền hoặc khóa tài khoản của chính mình');
  const map = { username: 'username', displayName: 'display_name', role: 'role', memberId: 'member_id', isActive: 'is_active' };
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(b)) {
    if (k === 'password') continue;
    if (map[k] && v !== undefined) {
      vals.push(v);
      sets.push(`${map[k]} = $${vals.length}`);
    }
  }
  if (b.password) {
    vals.push(await bcrypt.hash(b.password, 10));
    sets.push(`password_hash = $${vals.length}`);
    sets.push('auth_version = auth_version + 1');
  }
  if (!sets.length) throw new HttpError(400, 'Không có gì để cập nhật');
  vals.push(id);
  const row = await db.one(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length} AND deleted_at IS NULL RETURNING id`, vals);
  if (!row) throw new HttpError(404, 'Không tìm thấy tài khoản');
  res.json(row);
});

r.delete('/:id', async (req, res) => {
  const id = intParam(req.params.id);
  if (id === req.user.id) throw new HttpError(400, 'Không thể xóa tài khoản của chính mình');

  const row = await db.one(
    `WITH locked_users AS (
       SELECT id, role, is_active, deleted_at
       FROM users WHERE id IN ($1, $2) ORDER BY id FOR UPDATE
     )
     UPDATE users SET deleted_at = now(), is_active = false, auth_version = auth_version + 1
     WHERE id = (SELECT id FROM locked_users WHERE id = $1 AND deleted_at IS NULL)
       AND EXISTS (SELECT 1 FROM locked_users WHERE id = $2 AND role = 'admin' AND is_active AND deleted_at IS NULL)
     RETURNING id`,
    [id, req.user.id],
  );
  if (!row) throw new HttpError(404, 'Không tìm thấy tài khoản có thể xóa');
  res.sendStatus(204);
});

export default r;
