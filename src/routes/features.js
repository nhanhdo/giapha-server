/**
 * Các tính năng đặc thù: Lịch giỗ (Âm lịch), Tính xưng hô (LCA), Tiện ích quy đổi lịch.
 */
import { randomUUID } from 'node:crypto';
import { json, Router } from 'express';
import { z } from 'zod';
import { db, pool, tx } from '../db/pool.js';
import { config } from '../config.js';
import { requirePerm, requireRead } from '../middleware/auth.js';
import { HttpError } from '../utils/http.js';
import { audit, loadCloudinary, loadKinshipGraph, managedAvatarId } from '../services/memberService.js';
import { createKinshipGraph, computeKinship } from '../shared/kinship.js';
import {
  canChiYear, lunarToSolar, memorialLabel, memorialSolarDate, parseISO, solarToLunar, todayVN, toISO, upcomingMemorials, weekdayVN,
} from '../shared/lunar.js';

const r = Router();

const BACKUP_PAGE_SIZE = 30;
const BACKUP_LOCK = 727_002;
const BACKUP_INTERVAL = 5 * 60_000;
const vnBackupTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

// One PostgreSQL statement gives all tables the same snapshot.
async function makeBackup(executor = db) {
  const data = await executor.one(`
    SELECT
      (SELECT COALESCE(jsonb_agg(to_jsonb(m) - 'created_by' - 'updated_by' - 'path' ORDER BY m.id), '[]'::jsonb) FROM members m) AS members,
      (SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.parent_id, p.child_id), '[]'::jsonb) FROM parent_child p) AS parent_child,
      (SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY m.id), '[]'::jsonb) FROM marriages m) AS marriages,
      (SELECT COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id), '[]'::jsonb) FROM branches b) AS branches
  `);
  const tables = {
    members: data.members.map(({ avatar_url, ...member }) => ({
      ...member,
      avatar_asset_id: managedAvatarId(avatar_url, member.id),
    })),
    parent_child: data.parentChild,
    marriages: data.marriages,
    branches: data.branches,
  };
  const createdAt = new Date().toISOString();
  const stamp = createdAt.slice(0, 19).replace(/[:T]/g, '-');
  const filename = `gia-pha-${stamp}Z.json`;
  const counts = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length]));
  return { filename, counts, file: { format: 'giapha-backup', version: 1, createdAt, clanName: config.clanName, tables } };
}

function sendBackup(res, filename, contents) {
  res.attachment(filename);
  res.setHeader('Cache-Control', 'private, no-store');
  res.type('json').send(contents);
}

async function saveCloudBackup(userId, scheduledFor = null) {
  const cloudinary = await loadCloudinary();
  const { filename, counts, file } = await makeBackup();
  const contents = Buffer.from(JSON.stringify(file));
  const id = randomUUID();
  const assetId = `giapha/backups/${id}.json`;
  try {
    await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({
        resource_type: 'raw', type: 'authenticated', public_id: assetId, overwrite: false, timeout: 25_000,
      }, (error) => error ? reject(error) : resolve());
      stream.once('error', reject);
      stream.end(contents);
    });
  } catch {
    throw new HttpError(502, 'Chưa lưu được bản sao lên cloud.');
  }
  try {
    return await tx(async (e) => {
      const record = await e.one(
        `INSERT INTO genealogy_backups (id, asset_id, filename, size_bytes, created_at, created_by, scheduled_for)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, filename, size_bytes, created_at, scheduled_for`,
        [id, assetId, filename, contents.length, file.createdAt, userId, scheduledFor],
      );
      await audit(e, userId, 'backup.cloud.create', 'genealogy', null, null, { id, counts, scheduledFor });
      return record;
    });
  } catch (error) {
    // A failed transaction must not leave an unlisted backup in cloud storage.
    await cloudinary.uploader.destroy(assetId, { resource_type: 'raw', type: 'authenticated', timeout: 8000 }).catch(() => {});
    throw error;
  }
}

export function startBackupSchedule() {
  if (!config.backupAutoEnabled) return () => {};

  async function tick() {
    const part = Object.fromEntries(vnBackupTime.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    if (Number(part.hour) < 2) return;
    const date = `${part.year}-${part.month}-${part.day}`;
    const client = await pool.connect();
    let locked = false;
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [BACKUP_LOCK]);
      locked = rows[0].locked;
      if (!locked) return;
      const existing = await client.query('SELECT 1 FROM genealogy_backups WHERE scheduled_for = $1', [date]);
      if (!existing.rowCount) await saveCloudBackup(null, date);
    } finally {
      const unlockFailed = locked && !await client.query('SELECT pg_advisory_unlock($1)', [BACKUP_LOCK]).catch(() => null);
      client.release(unlockFailed);
    }
  }

  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch {
      console.error('[backup] Không tạo được bản sao lưu tự động. Sẽ thử lại.');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, BACKUP_INTERVAL).unref();
  run();
  return () => clearInterval(timer);
}

r.get('/backup/status', requirePerm('backup:download'), async (req, res) => {
  const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
  const kind = z.enum(['all', 'automatic']).default('all').parse(req.query.kind);
  const [counts, records, latest, cloud] = await Promise.all([
    db.one(`SELECT
      (SELECT count(*) FROM members) AS members,
      (SELECT count(*) FROM parent_child) AS parent_child,
      (SELECT count(*) FROM marriages) AS marriages,
      (SELECT count(*) FROM branches) AS branches`),
    db.q(`SELECT id, filename, size_bytes, created_at, scheduled_for, inline_contents IS NOT NULL AS safety FROM genealogy_backups
          WHERE ($3::boolean = false OR scheduled_for IS NOT NULL)
          ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
      [BACKUP_PAGE_SIZE + 1, (page - 1) * BACKUP_PAGE_SIZE, kind === 'automatic']),
    db.one(`SELECT created_at FROM genealogy_backups WHERE inline_contents IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`),
    loadCloudinary().then(() => true, () => false),
  ]);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({
    counts, records: records.slice(0, BACKUP_PAGE_SIZE), hasNext: records.length > BACKUP_PAGE_SIZE,
    latestAt: latest?.createdAt ?? null, cloudAvailable: cloud, automatic: cloud && config.backupAutoEnabled,
  });
});

r.get('/backup', requirePerm('backup:download'), async (req, res) => {
  const { filename, counts, file } = await makeBackup();
  await audit(db, req.user.id, 'backup.download', 'genealogy', null, null, { createdAt: file.createdAt, counts });
  sendBackup(res, filename, JSON.stringify(file));
});

r.post('/backup/cloud', requirePerm('backup:download'), async (req, res) => {
  const record = await saveCloudBackup(req.user.id);
  res.status(201).json(record);
});

r.get('/backup/cloud/:id', requirePerm('backup:download'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const record = await db.one('SELECT asset_id, filename, inline_contents FROM genealogy_backups WHERE id = $1', [id]);
  if (!record) throw new HttpError(404, 'Không tìm thấy bản sao lưu.');
  if (record.inlineContents) {
    await audit(db, req.user.id, 'backup.safety.download', 'genealogy', null, null, { id });
    return sendBackup(res, record.filename, JSON.stringify(record.inlineContents));
  }
  const cloudinary = await loadCloudinary();
  const url = cloudinary.utils.private_download_url(record.assetId, undefined, {
    resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 60,
  });
  let contents;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error();
    contents = Buffer.from(await response.arrayBuffer());
  } catch {
    throw new HttpError(502, 'Chưa tải được bản sao lưu từ cloud.');
  }
  await audit(db, req.user.id, 'backup.cloud.download', 'genealogy', null, null, { id });
  sendBackup(res, record.filename, contents);
});

const restoreId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1);
const restoreSmallId = restoreId.max(2_147_483_646);
const rowSchema = {
  members: z.looseObject({
    id: restoreId, full_name: z.string().trim().min(1), gender: z.enum(['male', 'female']),
    is_alive: z.boolean(), is_lineage: z.boolean(), generation: z.number().int().min(1).max(32767),
    lineage_parent_id: restoreId.nullable(), birth_lunar_leap: z.boolean(), death_lunar_leap: z.boolean(),
    created_at: z.iso.datetime({ offset: true }), avatar_asset_id: z.string().nullable(),
  }),
  parent_child: z.looseObject({
    parent_id: restoreId, child_id: restoreId, parent_role: z.enum(['father', 'mother']),
    relation_type: z.enum(['biological', 'adopted', 'step']), marriage_id: restoreId.nullable(),
  }),
  marriages: z.looseObject({
    id: restoreId, husband_id: restoreId, wife_id: restoreId,
    wife_rank: z.number().int().min(1).max(32767), marriage_order: z.number().int().min(1).max(32767),
    status: z.enum(['married', 'divorced', 'widowed', 'separated']), created_at: z.iso.datetime({ offset: true }),
  }),
  branches: z.looseObject({
    id: restoreSmallId, founder_id: restoreId, parent_id: restoreSmallId.nullable(),
    name: z.string().trim().min(1), sort_order: z.number().int(),
  }),
};
const backupSchema = z.object({
  format: z.literal('giapha-backup'), version: z.literal(1), createdAt: z.iso.datetime({ offset: true }), clanName: z.string(),
  tables: z.object(Object.fromEntries(Object.entries(rowSchema).map(([name, schema]) => [name, z.array(schema)]))),
});
const RESTORE_CONFIRMATION = 'KHÔI PHỤC';
const restorableMemberColumns = [
  'full_name', 'courtesy_name', 'pen_name', 'posthumous_name', 'common_name', 'gender', 'birth_order',
  'birth_date', 'birth_year', 'birth_lunar_day', 'birth_lunar_month', 'birth_lunar_year', 'birth_lunar_leap',
  'is_alive', 'death_date', 'death_year', 'death_lunar_day', 'death_lunar_month', 'death_lunar_year', 'death_lunar_leap',
  'generation', 'is_lineage', 'hometown', 'occupation', 'burial_place', 'biography', 'avatar_url', 'note', 'created_at',
];

function validateBackup(snapshot) {
  const file = backupSchema.parse(snapshot);
  if (file.clanName.normalize('NFC') !== config.clanName.normalize('NFC')) {
    throw new HttpError(400, 'Tệp sao lưu thuộc một gia phả khác.');
  }
  const { members, parent_child, marriages, branches } = file.tables;
  const ids = new Set(members.map(({ id }) => id));
  const marriageIds = new Set(marriages.map(({ id }) => id));
  const branchIds = new Set(branches.map(({ id }) => id));
  const pairIds = new Set(parent_child.map(({ parent_id, child_id }) => `${parent_id}:${child_id}`));
  if (ids.size !== members.length || marriageIds.size !== marriages.length ||
      branchIds.size !== branches.length || pairIds.size !== parent_child.length) {
    throw new HttpError(400, 'Tệp sao lưu có bản ghi trùng.');
  }
  if (members.some((row) => (row.lineage_parent_id !== null && !ids.has(row.lineage_parent_id)) ||
      (row.avatar_asset_id && !managedAvatarId(`cloudinary:${row.avatar_asset_id}`, row.id))) ||
      marriages.some((row) => !ids.has(row.husband_id) || !ids.has(row.wife_id) || row.husband_id === row.wife_id) ||
      parent_child.some((row) => !ids.has(row.parent_id) || !ids.has(row.child_id) || row.parent_id === row.child_id ||
        (row.marriage_id !== null && !marriageIds.has(row.marriage_id))) ||
      branches.some((row) => !ids.has(row.founder_id) || (row.parent_id !== null && !branchIds.has(row.parent_id)))) {
    throw new HttpError(400, 'Tệp có mã tham chiếu hoặc quan hệ không hợp lệ.');
  }
  function levels(rows, parentKey) {
    const byParent = new Map();
    for (const row of rows) {
      const parent = row[parentKey];
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(row);
    }
    const groups = [];
    let seen = 0;
    for (let level = byParent.get(null) ?? []; level.length; level = level.flatMap(({ id }) => byParent.get(id) ?? [])) {
      groups.push(level);
      seen += level.length;
    }
    if (seen !== rows.length) throw new HttpError(400, 'Tệp chứa quan hệ chi hoặc dòng tộc bị lặp.');
    return groups;
  }
  const memberLevels = levels(members, 'lineage_parent_id');
  levels(branches, 'parent_id');
  const counts = Object.fromEntries(Object.entries(file.tables).map(([key, rows]) => [key, rows.length]));
  return { file, counts, memberLevels };
}

async function restoreGenealogy(e, { file, memberLevels }) {
  const { members, parent_child, marriages, branches } = file.tables;
  const memberIds = members.map(({ id }) => id);
  // Break the old tree first; reattach members only after their new parents exist.
  await e.q('DELETE FROM parent_child');
  await e.q('DELETE FROM marriages');
  await e.q('DELETE FROM branches');
  await e.q('UPDATE members SET lineage_parent_id = NULL WHERE lineage_parent_id IS NOT NULL');
  // Keep proposals themselves even when the restored snapshot does not contain their target.
  await e.q('UPDATE edit_suggestions SET target_member_id = NULL WHERE target_member_id <> ALL($1::bigint[])', [memberIds]);
  await e.q('DELETE FROM members WHERE id <> ALL($1::bigint[])', [memberIds]);
  const columns = restorableMemberColumns.join(', ');
  await e.q(
    `INSERT INTO members (id, ${columns})
     SELECT id, ${columns} FROM jsonb_populate_recordset(NULL::members, $1)
     ON CONFLICT (id) DO UPDATE SET ${restorableMemberColumns.map((name) => `${name} = EXCLUDED.${name}`).join(', ')}`,
    [JSON.stringify(members.map(({ avatar_asset_id, ...row }) => ({
      ...row, avatar_url: avatar_asset_id ? `cloudinary:${avatar_asset_id}` : null,
    })))],
  );

  for (const level of memberLevels.slice(1)) {
    await e.q(
      `UPDATE members m SET lineage_parent_id = links.parent_id
       FROM unnest($1::bigint[], $2::bigint[]) AS links(id, parent_id) WHERE m.id = links.id`,
      [level.map(({ id }) => id), level.map(({ lineage_parent_id }) => lineage_parent_id)],
    );
  }

  for (const [table, rows] of Object.entries({ marriages, parent_child, branches })) {
    await e.q(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1)`, [JSON.stringify(rows)]);
  }
  // Only advance sequences. Reusing old IDs could attach new profiles to historical references.
  for (const [table, rows] of Object.entries({ members, marriages, branches })) {
    const maxId = rows.reduce((max, row) => Math.max(max, row.id), 0);
    const sequence = `${table}_id_seq`;
    const current = await e.one(`SELECT last_value, is_called FROM ${sequence}`);
    if (maxId >= current.lastValue + Number(current.isCalled)) {
      await e.q(`ALTER SEQUENCE ${sequence} RESTART WITH ${maxId + 1}`);
    }
  }
}

export const backupRestoreRoutes = Router();
const restoreBody = [requirePerm('backup:restore'), json({ limit: '12mb' })];
backupRestoreRoutes.post('/validate', ...restoreBody, (req, res) => {
  const { file, counts } = validateBackup(req.body);
  res.json({ createdAt: file.createdAt, counts });
});

backupRestoreRoutes.post('/restore', ...restoreBody, async (req, res) => {
  const { snapshot } = z.object({ confirm: z.literal(RESTORE_CONFIRMATION), snapshot: z.unknown() }).parse(req.body);
  const backup = validateBackup(snapshot);
  const safetyId = await tx(async (e) => {
    await e.q("SET LOCAL lock_timeout = '5s'");
    await e.q('LOCK TABLE members, marriages, parent_child, branches, users, edit_suggestions IN SHARE ROW EXCLUSIVE MODE');
    const current = await makeBackup(e);
    const id = randomUUID();
    const contents = JSON.stringify(current.file);
    await e.q(
      `INSERT INTO genealogy_backups (id, asset_id, filename, size_bytes, created_at, created_by, inline_contents)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, `restore-point:${id}`, current.filename, Buffer.byteLength(contents), current.file.createdAt, req.user.id, contents],
    );
    await restoreGenealogy(e, backup);
    await audit(e, req.user.id, 'backup.restore', 'genealogy', null, null, { safetyId: id, counts: backup.counts });
    return id;
  }).catch((error) => {
    if (error.code === '55P03' || error.code === '40P01') {
      throw new HttpError(409, 'Dữ liệu đang được cập nhật. Vui lòng thử lại.');
    }
    if (/^(22|23|P0001)/.test(error.code ?? '')) {
      throw new HttpError(400, 'Dữ liệu trong tệp vi phạm ràng buộc gia phả. Phiên khôi phục đã được hủy.');
    }
    throw error;
  });
  res.json({ safetyId, counts: backup.counts });
});

const deceasedQuery = () =>
  db.q(`SELECT m.id, m.full_name, m.gender, m.generation, m.is_lineage, m.death_date, m.death_year,
               m.death_lunar_day, m.death_lunar_month, m.death_lunar_year, m.death_lunar_leap, m.burial_place,
               (SELECT string_agg(s.full_name, ', ') FROM marriages g
                  JOIN members s ON s.id = CASE WHEN g.husband_id = m.id THEN g.wife_id ELSE g.husband_id END
                 WHERE m.id IN (g.husband_id, g.wife_id)) AS spouse_names
          FROM members m
         WHERE NOT m.is_alive AND m.death_lunar_day IS NOT NULL AND m.death_lunar_month IS NOT NULL`);

/**
 * GET /api/memorials/upcoming?days=30&from=YYYY-MM-DD
 * Quy đổi ngày mất (Âm lịch) sang Dương lịch của năm hiện tại/năm sau và lọc trong N ngày tới.
 */
r.get('/memorials/upcoming', requireRead, async (req, res) => {
  const q = z.object({ days: z.coerce.number().int().min(1).max(400).default(30), from: z.string().optional() }).parse(req.query);
  const from = q.from ? parseISO(q.from) : todayVN();
  const items = upcomingMemorials(await deceasedQuery(), { days: q.days, from });
  const lunarToday = solarToLunar(from.day, from.month, from.year);
  res.json({
    today: toISO(from),
    todayLunar: { ...lunarToday, text: `${lunarToday.day}/${lunarToday.month} năm ${canChiYear(lunarToday.year)}` },
    days: q.days,
    items,
  });
});

/**
 * GET /api/memorials/calendar.ics?token=<calendar_token>
 * Lịch giỗ dạng iCalendar – đăng ký trên Google Calendar / iPhone để nhận nhắc nhở tự động
 * (nhắc trước 7 ngày và 1 ngày).
 */
r.get('/memorials/calendar.ics', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (config.readAccess !== 'public') {
    const token = z.string().uuid().safeParse(req.query.token);
    const u = token.success ? await db.one(`SELECT id FROM users WHERE calendar_token = $1 AND is_active`, [token.data]) : null;
    if (!u) throw new HttpError(401, 'Thiếu hoặc sai token lịch');
  }
  const members = await deceasedQuery();
  const today = todayVN();
  const ly = solarToLunar(today.day, today.month, today.year).year;
  const esc = (s) => String(s ?? '').replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const ymd = (iso) => iso.replaceAll('-', '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GiaPha//Lich Gio//VI', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(`Lịch giỗ ${config.clanName}`)}`, 'X-WR-TIMEZONE:Asia/Ho_Chi_Minh'];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  for (const m of members) {
    for (const year of [ly, ly + 1]) {
      const mem = memorialSolarDate(m.deathLunarDay, m.deathLunarMonth, year);
      if (!mem) continue;
      const nth = m.deathLunarYear ? year - m.deathLunarYear : null;
      if (nth !== null && nth < 1) continue;
      const start = toISO(mem.solar);
      const endJs = new Date(Date.UTC(mem.solar.year, mem.solar.month - 1, mem.solar.day + 1));
      const end = endJs.toISOString().slice(0, 10);
      lines.push(
        'BEGIN:VEVENT',
        `UID:gio-${m.id}-${year}@giapha`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${ymd(start)}`,
        `DTEND;VALUE=DATE:${ymd(end)}`,
        `SUMMARY:${esc(`Giỗ ${m.fullName}${m.generation ? ` (đời ${m.generation})` : ''}`)}`,
        `DESCRIPTION:${esc(`${nth ? memorialLabel(nth) : 'Ngày giỗ'} – ngày ${mem.lunar.day}/${mem.lunar.month} năm ${canChiYear(year)} (Âm lịch).` +
          (m.burialPlace ? `\nMộ phần: ${m.burialPlace}` : ''))}`,
        'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-P7D', `DESCRIPTION:${esc(`Còn 7 ngày đến giỗ ${m.fullName}`)}`, 'END:VALARM',
        'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-P1D', `DESCRIPTION:${esc(`Ngày mai giỗ ${m.fullName}`)}`, 'END:VALARM',
        'END:VEVENT',
      );
    }
  }
  lines.push('END:VCALENDAR');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="lich-gio.ics"');
  res.send(lines.join('\r\n'));
});

/**
 * GET /api/kinship?a=<id>&b=<id>
 * Tìm tổ tiên chung gần nhất (LCA) và trả về cách xưng hô Bắc/Trung/Nam.
 */
r.get('/kinship', requireRead, async (req, res) => {
  const { a, b } = z.object({ a: z.coerce.number().int(), b: z.coerce.number().int() }).parse(req.query);
  const { members, marriages } = await loadKinshipGraph(db, a, b);
  res.json(computeKinship(createKinshipGraph(members, marriages), a, b));
});

/**
 * GET /api/lunar/convert?solar=YYYY-MM-DD
 * GET /api/lunar/convert?lunarDay=&lunarMonth=&lunarYear=&leap=
 */
r.get('/lunar/convert', (req, res) => {
  const q = req.query;
  if (q.solar) {
    const s = parseISO(String(q.solar));
    const l = solarToLunar(s.day, s.month, s.year);
    return res.json({ solar: toISO(s), weekday: weekdayVN(s), lunar: { ...l, yearName: canChiYear(l.year) } });
  }
  const p = z
    .object({ lunarDay: z.coerce.number().int().min(1).max(30), lunarMonth: z.coerce.number().int().min(1).max(12),
      lunarYear: z.coerce.number().int().min(1800).max(2199), leap: z.enum(['true', 'false']).optional() })
    .parse(q);
  const s = lunarToSolar(p.lunarDay, p.lunarMonth, p.lunarYear, p.leap === 'true');
  if (!s) throw new HttpError(400, 'Ngày Âm lịch không tồn tại (kiểm tra tháng nhuận)');
  res.json({ solar: toISO(s), weekday: weekdayVN(s), lunar: { day: p.lunarDay, month: p.lunarMonth, year: p.lunarYear, leap: p.leap === 'true', yearName: canChiYear(p.lunarYear) } });
});

export default r;
