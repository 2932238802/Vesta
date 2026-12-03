import { Router } from 'express'
import { noStore } from '../../auth'
import { db, normalizeReportMode } from '../../db'
import { rosterGroupOrderSql } from '../../db/roster-groups'
import { log } from '../../log'
import { clampString, parseJson } from '../../util'
import { selectRosterGroupId } from './roster-group-id'
import {
  CONSULT_RESULTS,
  normalizeConsultResult,
  ROSTER_CATEGORIES,
  rosterCategoryMatches,
  rosterStage
} from './shared'
import type { InviteRow, RosterRow, RosterStage } from './shared'

export const rosterRouter = Router()

rosterRouter.get('/roster', (req, res) => {
  noStore(res)
  const q = clampString(req.query.q, 80)
  const requested = clampString(req.query.category, 20)
  const category = ROSTER_CATEGORIES.has(requested) ? requested : ''
  const requestedGroupId = clampString(req.query.groupId, 100)

  const columns = `i.id AS invite_id, i.token, i.name, i.note, i.channel,
          i.created_at AS invite_created_at, i.opened_at, i.submitted_at, i.expires_at,
          i.consulted, i.consult_result, i.priority,
          s.id AS submission_id, s.survey_id, s.report_mode, s.slug, s.total,
          s.claimed_at, s.slots, s.contact_status, s.created_at AS submission_created_at`
  const validMember = `EXISTS (
          SELECT 1 FROM roster_group_members m
          JOIN roster_groups g ON g.id = m.group_id
          WHERE m.invite_id = i.id AND g.deleted_at IS NULL
        )`
  // 名单与归档各取 1000 行，避免归档人数把名单挤掉。
  const rows = db
    .prepare(
      `SELECT ${columns}
       FROM invites i
       LEFT JOIN submissions s ON s.invite_id = i.id
       WHERE ${validMember}
       ORDER BY i.consulted DESC, COALESCE(s.created_at, i.created_at) DESC, i.id
       LIMIT 1000`
    )
    .all() as unknown as RosterRow[]
  const archiveRows = db
    .prepare(
      `SELECT ${columns}
       FROM invites i
       LEFT JOIN submissions s ON s.invite_id = i.id
       WHERE NOT ${validMember}
       ORDER BY i.consulted DESC, COALESCE(s.created_at, i.created_at) DESC, i.id
       LIMIT 1000`
    )
    .all() as unknown as RosterRow[]

  const groupRows = db
    .prepare(
      `SELECT id, name, is_default, sort_order FROM roster_groups
       WHERE deleted_at IS NULL
       ORDER BY ${rosterGroupOrderSql()}`
    )
    .all() as { id: string; name: string; is_default: number; sort_order: number }[]
  // 默认组在界面隐藏：旧链接即使带默认组 id，也按“全部”处理，避免隐形过滤。
  const groupId = selectRosterGroupId(groupRows, requestedGroupId)

  // 成员关系一次查完并按邀请归并，避免 1000 行逐行查询。
  const inviteIds = [...new Set([...rows, ...archiveRows].map((row) => row.invite_id))]
  const groupsByInvite = new Map<string, { id: string; name: string }[]>()
  for (let start = 0; start < inviteIds.length; start += 500) {
    const chunk = inviteIds.slice(start, start + 500)
    const members = db
      .prepare(
        `SELECT m.invite_id, g.id, g.name
         FROM roster_group_members m
         JOIN roster_groups g ON g.id = m.group_id
         WHERE g.deleted_at IS NULL AND m.invite_id IN (${chunk.map(() => '?').join(',')})
         ORDER BY ${rosterGroupOrderSql('g.')}`
      )
      .all(...chunk) as { invite_id: string; id: string; name: string }[]
    for (const member of members) {
      const list = groupsByInvite.get(member.invite_id) ?? []
      list.push({ id: member.id, name: member.name })
      groupsByInvite.set(member.invite_id, list)
    }
  }

  const totalCounts = new Map<string, number>()
  const totals = db
    .prepare(
      `SELECT m.group_id AS group_id, COUNT(*) AS n
       FROM roster_group_members m
       JOIN roster_groups g ON g.id = m.group_id
       WHERE g.deleted_at IS NULL
       GROUP BY m.group_id`
    )
    .all() as { group_id: string; n: number }[]
  for (const total of totals) totalCounts.set(total.group_id, Number(total.n))

  const prepared = rows.map((row) => ({ row, stage: rosterStage(row) }))
  const preparedArchive = archiveRows.map((row) => ({ row, stage: rosterStage(row) }))

  const needle = q.toLocaleLowerCase()
  const matchesQuery = ({ row }: { row: RosterRow }): boolean =>
    !needle ||
    [row.name, row.note, row.channel].some((value) =>
      String(value ?? '')
        .toLocaleLowerCase()
        .includes(needle)
    )
  const queryFiltered = prepared.filter(matchesQuery)
  const queryFilteredArchive = preparedArchive.filter(matchesQuery)

  const counts: Record<string, number> = {
    all: queryFiltered.length,
    unsubmitted: 0,
    pending: 0,
    opened: 0,
    expired: 0,
    unclaimed: 0,
    new: 0,
    contacted: 0,
    scheduled: 0,
    done: 0
  }
  for (const item of queryFiltered) {
    counts[item.stage] += 1
    if (item.stage === 'pending' || item.stage === 'opened' || item.stage === 'expired') {
      counts.unsubmitted += 1
    }
  }

  const categoryMatched = queryFiltered.filter((item) =>
    rosterCategoryMatches(category, item.stage)
  )
  const archiveMatched = queryFilteredArchive.filter((item) =>
    rosterCategoryMatches(category, item.stage)
  )

  const groupCounts = new Map<string, number>()
  for (const { row } of categoryMatched) {
    for (const group of groupsByInvite.get(row.invite_id) ?? []) {
      groupCounts.set(group.id, (groupCounts.get(group.id) ?? 0) + 1)
    }
  }
  const groups = groupRows.map((group) => ({
    id: group.id,
    name: group.name,
    count: groupCounts.get(group.id) ?? 0,
    totalCount: totalCounts.get(group.id) ?? 0,
    default: Boolean(group.is_default),
    sortOrder: group.sort_order
  }))

  const toRow = ({ row, stage }: { row: RosterRow; stage: RosterStage }) => ({
    id: row.invite_id,
    inviteId: row.invite_id,
    submissionId: row.submission_id,
    token: row.token,
    name: row.name,
    note: row.note,
    channel: row.channel,
    stage,
    inviteCreatedAt: row.invite_created_at,
    openedAt: row.opened_at,
    submittedAt: row.submitted_at ?? row.submission_created_at,
    expiresAt: row.expires_at,
    total: row.total,
    consulted: Boolean(row.consulted),
    consultResult: normalizeConsultResult(row.consult_result),
    priority: row.priority ?? '',
    groups: groupsByInvite.get(row.invite_id) ?? [],
    reportMode: row.submission_id ? normalizeReportMode(row.report_mode) : null,
    claimed: Boolean(row.claimed_at),
    slots: parseJson<string[]>(row.slots, []),
    contactStatus: row.contact_status,
    reportSlug: row.slug,
    reportPath: row.slug ? `/r/${row.slug}` : null,
    detailPath: row.submission_id ? `/admin/submissions/${row.submission_id}` : null
  })

  const roster = categoryMatched
    .filter(
      (item) =>
        !groupId ||
        (groupsByInvite.get(item.row.invite_id) ?? []).some((group) => group.id === groupId)
    )
    .map(toRow)

  res.json({
    roster,
    archive: archiveMatched.map(toRow),
    groups,
    groupId,
    archiveCount: archiveMatched.length,
    counts
  })
})

/**
 * 名单里的咨询标记 / 咨询结果 / 手工优先级都挂在邀请上：未提交的邀请也能改，
 * 删掉答卷后咨询信息不会跟着消失。
 */
rosterRouter.patch('/roster/:inviteId', (req, res) => {
  noStore(res)
  const body = req.body ?? {}
  const hasConsulted = 'consulted' in body
  const hasResult = 'consultResult' in body
  const hasPriority = 'priority' in body
  const consultedInput: unknown = body.consulted
  const resultInput: unknown = body.consultResult
  const priorityInput: unknown = body.priority
  if (!hasConsulted && !hasResult && !hasPriority) {
    res.status(400).json({ error: '没有需要更新的内容' })
    return
  }
  if (hasConsulted && typeof consultedInput !== 'boolean') {
    res.status(400).json({ error: '咨询状态格式不对' })
    return
  }
  if (hasResult && resultInput !== '' && !CONSULT_RESULTS.has(resultInput as string)) {
    res.status(400).json({ error: '咨询结果不在允许范围' })
    return
  }
  if (hasPriority && typeof priorityInput !== 'string') {
    res.status(400).json({ error: '优先级格式不对' })
    return
  }

  const inviteId = String(req.params.inviteId)
  const row = db
    .prepare('SELECT id, consulted, consult_result, priority FROM invites WHERE id = ?')
    .get(inviteId) as Pick<InviteRow, 'id' | 'consulted' | 'consult_result' | 'priority'> | undefined
  if (!row) {
    res.status(404).json({ error: '记录不存在' })
    return
  }

  // 取消咨询时服务端强制清空结果，即使请求里带了非空结果。
  const consulted = hasConsulted ? (consultedInput as boolean) : Boolean(row.consulted)
  const nextResult = consulted
    ? hasResult
      ? (resultInput as string)
      : normalizeConsultResult(row.consult_result)
    : ''
  const nextPriority = hasPriority
    ? (priorityInput as string).trim().slice(0, 20)
    : row.priority

  const updates: string[] = []
  const values: (string | number)[] = []
  const changed: string[] = []
  if (hasConsulted && consulted !== Boolean(row.consulted)) {
    updates.push('consulted = ?')
    values.push(consulted ? 1 : 0)
    changed.push('consulted')
  }
  if (nextResult !== normalizeConsultResult(row.consult_result)) {
    updates.push('consult_result = ?')
    values.push(nextResult)
    changed.push('consult_result')
  }
  if (nextPriority !== row.priority) {
    updates.push('priority = ?')
    values.push(nextPriority)
    changed.push('priority')
  }

  if (updates.length > 0) {
    values.push(inviteId)
    db.prepare(`UPDATE invites SET ${updates.join(', ')} WHERE id = ?`).run(...values)
    log.info('roster.consult_updated', {
      reqId: res.locals.reqId,
      inviteId,
      changed: changed.join(','),
      admin: res.locals.admin
    })
  }
  res.json({ ok: true })
})

rosterRouter.post('/roster/batch-delete', (req, res) => {
  noStore(res)
  const raw: unknown[] = Array.isArray(req.body?.inviteIds)
    ? (req.body.inviteIds as unknown[])
    : []
  const ids: string[] = []
  for (const rawId of raw) {
    if (typeof rawId !== 'string') continue
    const id = rawId.trim()
    // 邀请 id 很短；超过 100 字符的项直接跳过，避免截断后误删到另一个 id。
    if (!id || id.length > 100 || ids.includes(id)) continue
    ids.push(id)
    if (ids.length >= 200) break
  }
  if (ids.length === 0) {
    res.status(400).json({ error: '没有选中要删除的记录' })
    return
  }

  let deleted = 0
  db.exec('BEGIN')
  try {
    for (const inviteId of ids) {
      // 先清分组成员关系，再删答卷、删邀请；没有答卷的记录直接删邀请。
      db.prepare('DELETE FROM roster_group_members WHERE invite_id = ?').run(inviteId)
      db.prepare('DELETE FROM submissions WHERE invite_id = ?').run(inviteId)
      const result = db.prepare('DELETE FROM invites WHERE id = ?').run(inviteId)
      if (Number(result.changes) > 0) deleted += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  res.json({ ok: true, deleted })
})
