/**
 * CR-008 学员名单分组排序用例（隔离 DATA_DIR）。
 *
 * 覆盖：
 * 1. 旧库补列：按 created_at DESC, id 回填 0..n-1；重复启动不重置自定义顺序；
 * 2. 新建用户组取 min(active non-default)-1，出现在最左；
 * 3. 排序接口正反例：完整列表 / 缺失 / 多余 / 重复 / 含默认组 / 非数组 / 幂等；
 * 4. 调序不改成员关系、归档（deleted_at）与默认组的 sort_order。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vesta-roster-order-'))
process.env.DATA_DIR = tempDir
process.env.LOG_LEVEL = 'error'

const { initSchema } = await import('../../db/schema')
const { db } = await import('../../db/connection')
const {
  applyRosterGroupOrder,
  ensureRosterGroupSchema,
  insertRosterGroup,
  nextRosterGroupSortOrder,
  rosterGroupOrderSql
} = await import('../../db/roster-groups')

initSchema()

// ---------- 1. 旧库补列与回填 ----------

// 还原 v2.12 之前的表结构（有 is_default，没有 sort_order）。
db.exec('DROP TABLE roster_groups')
db.exec(`
  CREATE TABLE roster_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    is_default INTEGER NOT NULL DEFAULT 0
  )
`)
const legacyGroups = [
  ['grp_old', '旧组', '2026-01-01T00:00:00.000Z', null, 0],
  ['grp_default', '默认分组', '2026-01-15T00:00:00.000Z', null, 1],
  ['grp_mid', '中间组', '2026-01-20T00:00:00.000Z', null, 0],
  ['grp_tie_a', '同时间 A', '2026-02-01T00:00:00.000Z', null, 0],
  ['grp_tie_b', '同时间 B', '2026-02-01T00:00:00.000Z', null, 0],
  ['grp_new', '新组', '2026-02-10T00:00:00.000Z', null, 0],
  ['grp_deleted', '已删组', '2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z', 0]
] as const
const insertLegacy = db.prepare(
  'INSERT INTO roster_groups (id, name, created_at, deleted_at, is_default) VALUES (?, ?, ?, ?, ?)'
)
for (const group of legacyGroups) insertLegacy.run(...group)

ensureRosterGroupSchema()
const columns = new Set(
  (db.prepare('PRAGMA table_info(roster_groups)').all() as { name: string }[]).map(
    (column) => column.name
  )
)
assert.ok(columns.has('is_default'), '旧库应保留 / 补齐 is_default')
assert.ok(columns.has('sort_order'), '旧库应补上 sort_order 列')

const sortOrders = () =>
  new Map(
    (
      db.prepare('SELECT id, sort_order FROM roster_groups').all() as {
        id: string
        sort_order: number
      }[]
    ).map((row) => [row.id, Number(row.sort_order)])
  )
const migrated = sortOrders()
assert.equal(migrated.get('grp_new'), 0, '最新创建的有效组排最左')
assert.equal(migrated.get('grp_tie_a'), 1, '同 created_at 按 id 升序稳定 tiebreak')
assert.equal(migrated.get('grp_tie_b'), 2)
assert.equal(migrated.get('grp_mid'), 3)
assert.equal(migrated.get('grp_default'), 4)
assert.equal(migrated.get('grp_old'), 5)
assert.equal(migrated.get('grp_deleted'), 0, '已删除组不参与回填')

// 模拟用户调序后重启：再次执行迁移不能重置顺序。
db.prepare("UPDATE roster_groups SET sort_order = 42 WHERE id = 'grp_old'").run()
ensureRosterGroupSchema()
assert.equal(sortOrders().get('grp_old'), 42, '重启不应重置用户调整过的顺序')

// ---------- 2. 新建组最左 ----------

assert.equal(nextRosterGroupSortOrder(), -1, '当前最小用户组 sort_order 为 0，新组取 -1')
const created = insertRosterGroup('刚建的分组', false)
assert.equal(created.sortOrder, -1)

const activeIds = () =>
  (
    db
      .prepare(
        `SELECT id FROM roster_groups WHERE deleted_at IS NULL ORDER BY ${rosterGroupOrderSql()}`
      )
      .all() as { id: string }[]
  ).map((row) => row.id)

const defaultId = 'grp_default'
assert.equal(
  activeIds().filter((id) => id !== defaultId)[0],
  created.id,
  '新建用户组出现在最左'
)
assert.ok(activeIds().includes(defaultId), '默认组仍在有效组里（由界面隐藏）')

// ---------- 3. 排序接口正反例 ----------

const userIds = () => activeIds().filter((id) => id !== defaultId)
const current = userIds()
const reversed = [...current].reverse()

// 预置成员关系，用来验证调序不会改动成员。
const addMember = db.prepare(
  'INSERT INTO roster_group_members (group_id, invite_id, created_at) VALUES (?, ?, ?)'
)
addMember.run(current[0], 'inv_member_1', '2026-03-01T00:00:00.000Z')
addMember.run(current[1], 'inv_member_1', '2026-03-01T00:00:00.000Z')
addMember.run(current[1], 'inv_member_2', '2026-03-01T00:00:00.000Z')
const memberOrder = () =>
  (
    db
      .prepare(
        `SELECT g.id FROM roster_group_members m
         JOIN roster_groups g ON g.id = m.group_id
         WHERE m.invite_id = 'inv_member_1' AND g.deleted_at IS NULL
         ORDER BY ${rosterGroupOrderSql('g.')}`
      )
      .all() as { id: string }[]
  ).map((row) => row.id)

const beforeMembers = Number(
  (db.prepare('SELECT COUNT(*) AS n FROM roster_group_members').get() as { n: number }).n
)
const beforeDeleted = new Map(
  (
    db.prepare('SELECT id, deleted_at FROM roster_groups').all() as {
      id: string
      deleted_at: string | null
    }[]
  ).map((row) => [row.id, row.deleted_at])
)
const defaultSortBefore = sortOrders().get(defaultId)

const valid = applyRosterGroupOrder(reversed)
assert.equal(valid.ok, true)
assert.deepEqual(userIds(), reversed, '成功保存后按提交顺序返回')
const orderedSort = sortOrders()
reversed.forEach((id, index) => assert.equal(orderedSort.get(id), index, '按 0..n-1 写入'))
const memberGroupIds = new Set([current[0], current[1]])
const expectedMemberOrder = reversed.filter((id) => memberGroupIds.has(id))
assert.deepEqual(
  memberOrder(),
  expectedMemberOrder,
  '成员分组标签按 sort_order 返回'
)

const repeat = applyRosterGroupOrder(reversed)
assert.equal(repeat.ok, true, '重复提交应幂等')
assert.deepEqual(userIds(), reversed, '幂等提交不改变顺序')

const notArray = applyRosterGroupOrder('not-an-array')
assert.equal(notArray.ok, false, '非数组应拒绝')
if (!notArray.ok) assert.equal(notArray.status, 400)

const emptyBody = applyRosterGroupOrder(undefined)
assert.equal(emptyBody.ok, false, '缺少 ids 应拒绝')

const duplicate = applyRosterGroupOrder([reversed[0], reversed[0], ...reversed.slice(1)])
assert.equal(duplicate.ok, false, '重复项应拒绝')
if (!duplicate.ok) assert.equal(duplicate.status, 400)

const missing = applyRosterGroupOrder(reversed.slice(1))
assert.equal(missing.ok, false)
if (!missing.ok) assert.equal(missing.status, 409, '缺失组应 409')

const extra = applyRosterGroupOrder([...reversed, 'grp_unknown'])
assert.equal(extra.ok, false)
if (!extra.ok) assert.equal(extra.status, 409, '不存在 / 多余组应 409')

const withDefault = applyRosterGroupOrder([defaultId, ...reversed.slice(1)])
assert.equal(withDefault.ok, false)
if (!withDefault.ok) assert.equal(withDefault.status, 400, '含默认组应 400')

const nonString = applyRosterGroupOrder([reversed[0], 42])
assert.equal(nonString.ok, false, '元素非字符串应拒绝')
if (!nonString.ok) assert.equal(nonString.status, 400)

const blank = applyRosterGroupOrder(['   ', ...reversed.slice(1)])
assert.equal(blank.ok, false, '空 / 纯空白 id 应拒绝')
if (!blank.ok) assert.equal(blank.status, 400)

const tooLong = applyRosterGroupOrder(['x'.repeat(101), ...reversed.slice(1)])
assert.equal(tooLong.ok, false, '超长 id 应拒绝')
if (!tooLong.ok) assert.equal(tooLong.status, 400)

const emptyWhileUserGroups = applyRosterGroupOrder([])
assert.equal(emptyWhileUserGroups.ok, false, '仍有用户组时空列表应拒绝')
if (!emptyWhileUserGroups.ok) assert.equal(emptyWhileUserGroups.status, 409)

// ---------- 3.5 真实 PUT 路由 ----------

const { default: express } = await import('express')
const { rosterGroupsRouter } = await import('./roster-groups')
const app = express()
app.use(express.json())
app.use(rosterGroupsRouter)
const server = app.listen(0)
await new Promise<void>((resolve) => server.once('listening', () => resolve()))
const address = server.address()
const port = typeof address === 'object' && address ? address.port : 0
const httpPut = async (body: unknown) => {
  const response = await fetch(`http://127.0.0.1:${port}/roster/groups/order`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return { status: response.status, body: (await response.json()) as { ok?: boolean; error?: string } }
}

const routeOrder = userIds()
const routeOk = await httpPut({ ids: routeOrder })
assert.equal(routeOk.status, 200, '真实 PUT 完整列表应 200')
assert.equal(routeOk.body.ok, true)
assert.deepEqual(userIds(), routeOrder, '真实 PUT 成功后顺序一致')

const routeMissing = await httpPut({ ids: routeOrder.slice(1) })
assert.equal(routeMissing.status, 409, '真实 PUT 缺失组应 409')

const routeNonString = await httpPut({ ids: [routeOrder[0], 42] })
assert.equal(routeNonString.status, 400, '真实 PUT 非字符串应 400')

const routeWithDefault = await httpPut({ ids: [defaultId, ...routeOrder.slice(1)] })
assert.equal(routeWithDefault.status, 400, '真实 PUT 含默认组应 400')

const routeMissingBody = await httpPut({})
assert.equal(routeMissingBody.status, 400, '真实 PUT 缺少 ids 应 400')

// ---------- 4. 成员 / 归档 / 默认组不受影响 ----------

const afterMembers = Number(
  (db.prepare('SELECT COUNT(*) AS n FROM roster_group_members').get() as { n: number }).n
)
assert.equal(afterMembers, beforeMembers, '调序不改变成员关系')
for (const [id, deletedAt] of beforeDeleted) {
  const row = db.prepare('SELECT deleted_at FROM roster_groups WHERE id = ?').get(id) as {
    deleted_at: string | null
  }
  assert.equal(row.deleted_at, deletedAt, `调序不改变分组归档状态：${id}`)
}
assert.equal(sortOrders().get(defaultId), defaultSortBefore, '默认组 sort_order 不被调序覆盖')

// 没有用户组时 `{ids:[]}` 是合法的幂等空操作。
db.prepare(
  'UPDATE roster_groups SET deleted_at = ? WHERE deleted_at IS NULL AND is_default = 0'
).run('2026-04-01T00:00:00.000Z')
assert.equal(userIds().length, 0, '前置：已无有效用户组')
const routeEmpty = await httpPut({ ids: [] })
assert.equal(routeEmpty.status, 200, '无用户组时真实 PUT 空列表应 200')
assert.equal(routeEmpty.body.ok, true)

await new Promise<void>((resolve) => server.close(() => resolve()))

console.log(
  '✓ 名单分组排用例通过：迁移回填 / 新建最左 / 排序边界与幂等 / 真实 PUT 路由 / 成员与归档不变'
)

db.close()
fs.rmSync(tempDir, { recursive: true, force: true })
