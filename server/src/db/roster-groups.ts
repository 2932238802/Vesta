import { log } from '../log'
import { db } from './connection'
import { getSetting, newId, now, setSetting } from './core'

const MIGRATION_MARKER = 'roster_groups_v2_migrated'
const DEFAULT_GROUP_NAME = '默认分组'

/** 名单分组的统一读顺序：默认组在前（界面隐藏），用户组按 sort_order 从左到右。 */
export function rosterGroupOrderSql(prefix = ''): string {
  return `${prefix}is_default DESC, ${prefix}sort_order ASC, ${prefix}created_at DESC, ${prefix}name ASC`
}

/** 旧库补列；表本身由 schema.ts 的 CREATE TABLE IF NOT EXISTS 负责。 */
export function ensureRosterGroupSchema(): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(roster_groups)').all() as { name: string }[]).map(
      (column) => column.name
    )
  )
  if (!columns.has('is_default')) {
    db.exec('ALTER TABLE roster_groups ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0')
  }
  // 只在列新加时按「新→旧」回填；ALTER 与回填同事务，避免加列后中断导致重启跳过回填。
  // 之后重启不重置用户调整过的顺序。
  if (!columns.has('sort_order')) {
    db.exec('BEGIN')
    try {
      db.exec('ALTER TABLE roster_groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0')
      const rows = db
        .prepare(
          'SELECT id FROM roster_groups WHERE deleted_at IS NULL ORDER BY created_at DESC, id'
        )
        .all() as { id: string }[]
      const update = db.prepare('UPDATE roster_groups SET sort_order = ? WHERE id = ?')
      rows.forEach((row, index) => update.run(index, row.id))
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

/** 新用户组插到最左：当前有效非默认组的最小 sort_order - 1；没有自建组时取 0。 */
export function nextRosterGroupSortOrder(): number {
  const row = db
    .prepare(
      'SELECT MIN(sort_order) AS min_order FROM roster_groups WHERE deleted_at IS NULL AND is_default = 0'
    )
    .get() as { min_order: number | null }
  return row.min_order === null ? 0 : Number(row.min_order) - 1
}

/** 新建分组（路由与用例共用）：用户组自动取最左，默认组隐藏不参与调序。 */
export function insertRosterGroup(
  name: string,
  isDefault: boolean
): { id: string; name: string; sortOrder: number } {
  const id = newId('grp')
  const sortOrder = isDefault ? 0 : nextRosterGroupSortOrder()
  db.prepare(
    `INSERT INTO roster_groups (id, name, created_at, deleted_at, is_default, sort_order)
     VALUES (?, ?, ?, NULL, ?, ?)`
  ).run(id, name, now(), isDefault ? 1 : 0, sortOrder)
  return { id, name, sortOrder }
}

export type ApplyRosterGroupOrderResult =
  | { ok: true }
  | { ok: false; status: number; error: string }

/**
 * 保存完整的分组顺序。必须恰好覆盖当前有效非默认组（允许空列表表示没有自建组）；
 * 缺失 / 多余 / 不存在 / 含默认组返回 409 或 400，重复提交幂等。只改 sort_order。
 */
export function applyRosterGroupOrder(rawIds: unknown): ApplyRosterGroupOrderResult {
  if (!Array.isArray(rawIds)) {
    return { ok: false, status: 400, error: '分组顺序格式不对' }
  }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const value of rawIds) {
    if (typeof value !== 'string') {
      return { ok: false, status: 400, error: '分组顺序格式不对' }
    }
    const id = value.trim()
    if (!id || id.length > 100) {
      return { ok: false, status: 400, error: '分组顺序里有无效的分组' }
    }
    if (seen.has(id)) {
      return { ok: false, status: 400, error: '分组顺序里有重复项' }
    }
    seen.add(id)
    ids.push(id)
  }

  const active = db
    .prepare('SELECT id, is_default FROM roster_groups WHERE deleted_at IS NULL')
    .all() as { id: string; is_default: number }[]
  const defaultIds = new Set(active.filter((group) => group.is_default).map((group) => group.id))
  for (const id of ids) {
    if (defaultIds.has(id)) {
      return { ok: false, status: 400, error: '默认分组不参与排序' }
    }
  }

  const activeUserIds = new Set(
    active.filter((group) => !group.is_default).map((group) => group.id)
  )
  if (ids.length !== activeUserIds.size || ids.some((id) => !activeUserIds.has(id))) {
    return { ok: false, status: 409, error: '分组列表已变化，请刷新后重试' }
  }

  const update = db.prepare('UPDATE roster_groups SET sort_order = ? WHERE id = ?')
  db.exec('BEGIN')
  try {
    ids.forEach((id, index) => update.run(index, id))
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return { ok: true }
}

/**
 * v2 分组迁移：保留有效旧组，把 invites.group_id 的单组归属导入成员表，
 * 确定唯一默认组，并让所有没有有效组的邀请进入默认组——升级后不会出现整份名单掉进归档。
 * 用 settings 标记保证只执行一次；失败回滚且不写标记，下次启动重试。
 */
export function migrateRosterGroupsV2(): void {
  if (getSetting(MIGRATION_MARKER)) return

  db.exec('BEGIN')
  try {
    const validGroups = db
      .prepare(
        'SELECT id, name FROM roster_groups WHERE deleted_at IS NULL ORDER BY created_at ASC, id'
      )
      .all() as { id: string; name: string }[]
    const validIds = new Set(validGroups.map((group) => group.id))

    const insertMember = db.prepare(
      'INSERT OR IGNORE INTO roster_group_members (group_id, invite_id, created_at) VALUES (?, ?, ?)'
    )
    const legacy = db
      .prepare(
        "SELECT id, group_id, created_at FROM invites WHERE group_id IS NOT NULL AND group_id <> ''"
      )
      .all() as { id: string; group_id: string; created_at: string }[]
    let imported = 0
    for (const row of legacy) {
      if (!validIds.has(row.group_id)) continue
      imported += Number(insertMember.run(row.group_id, row.id, row.created_at ?? now()).changes)
    }

    const existingDefault = db
      .prepare(
        `SELECT id FROM roster_groups
         WHERE deleted_at IS NULL AND name = ?
         ORDER BY created_at ASC, id LIMIT 1`
      )
      .get(DEFAULT_GROUP_NAME) as { id: string } | undefined
    let defaultId = existingDefault?.id ?? ''
    if (!defaultId) {
      defaultId = newId('grp')
      db.prepare(
        `INSERT INTO roster_groups (id, name, created_at, deleted_at, is_default)
         VALUES (?, ?, ?, NULL, 1)`
      ).run(defaultId, DEFAULT_GROUP_NAME, now())
    }
    // 有效组里只保留一个默认组；优先复用同名旧组，否则用刚建的。
    db.prepare('UPDATE roster_groups SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(
      defaultId
    )

    const defaulted = Number(
      db
        .prepare(
          `INSERT OR IGNORE INTO roster_group_members (group_id, invite_id, created_at)
           SELECT ?, i.id, i.created_at FROM invites i
           WHERE NOT EXISTS (
             SELECT 1 FROM roster_group_members m
             JOIN roster_groups g ON g.id = m.group_id
             WHERE m.invite_id = i.id AND g.deleted_at IS NULL
           )`
        )
        .run(defaultId).changes
    )

    setSetting(MIGRATION_MARKER, now())
    db.exec('COMMIT')
    log.info('db.roster_groups_migrated', {
      groups: validGroups.length,
      imported,
      defaulted
    })
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** 新邀请默认进这个组；手工改库导致没有有效组时返回空串，邀请照常创建。 */
export function getDefaultGroupId(): string {
  const row = db
    .prepare(
      `SELECT id FROM roster_groups
       WHERE deleted_at IS NULL
       ORDER BY is_default DESC, created_at ASC, id LIMIT 1`
    )
    .get() as { id: string } | undefined
  return row?.id ?? ''
}
