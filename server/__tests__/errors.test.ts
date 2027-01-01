import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import app from '../app'
import { readMessages, readMeta, sessionDir, writeMessages, writeMeta } from '../lib/session-fs'
import type { MessageRecord } from '../lib/session-fs'

let root: string
let sessionId: string
let dir: string

const q = (ws: string) => `?workspace=${encodeURIComponent(ws)}`

const errorsUrl = (at?: string) =>
  `/api/sessions/${sessionId}/errors${q(root)}${at === undefined ? '' : `&at=${encodeURIComponent(at)}`}`

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'word-games-errors-'))
  process.env.APP_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'word-games-app-'))
  process.env.PROVIDERS_FILE = path.join(root, 'providers.json')
  const created = await app.request(`/api/sessions${q(root)}`, { method: 'POST' })
  sessionId = ((await created.json()) as { session: { id: string } }).session.id
  dir = sessionDir(root, sessionId)
})

afterEach(() => {
  delete process.env.PROVIDERS_FILE
})

describe('清除消息流里的系统错误', () => {
  it('清空全部：只删系统错误，保留大纲、情节与回合号', async () => {
    const seeded: MessageRecord[] = [
      { role: 'director', turn: 0, at: '2026-12-01T10:00:00.000Z', text: '敲门' },
      {
        role: 'narrative',
        turn: 0,
        at: '2026-12-01T10:00:01.000Z',
        text: '门开了。',
        nextOptions: ['进去', '转身'],
      },
      { role: 'system', at: '2026-12-01T10:00:02.000Z', kind: 'error', text: '404 "Model not found"' },
      { role: 'system', at: '2026-12-01T10:00:03.000Z', kind: 'error', text: '504 upstream timeout' },
      { role: 'director', turn: 1, at: '2026-12-01T10:01:00.000Z', text: '听见脚步声' },
    ]
    writeMessages(dir, seeded)
    const metaBefore = { ...readMeta(dir), turn: 2 }
    writeMeta(dir, metaBefore)

    const res = await app.request(errorsUrl(), { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; removed: number; messages: MessageRecord[] }
    expect(body.ok).toBe(true)
    expect(body.removed).toBe(2)
    expect(body.messages).toEqual(seeded.filter((m) => m.role !== 'system'))
    expect(readMessages(dir)).toEqual(body.messages)
    expect(readMeta(dir)).toEqual(metaBefore)
  })

  it('按 at 只删一条，其余错误与相邻记录不动', async () => {
    const first = '2026-12-01T10:00:02.000Z'
    const second = '2026-12-01T10:00:03.000Z'
    const seeded: MessageRecord[] = [
      { role: 'director', turn: 0, at: '2026-12-01T10:00:00.000Z', text: '敲门' },
      { role: 'system', at: first, kind: 'error', text: '404 "Model not found"' },
      { role: 'narrative', turn: 0, at: '2026-12-01T10:00:01.000Z', text: '门开了。' },
      { role: 'system', at: second, kind: 'error', text: '404 Model "gemini-4-carbon" is not supported' },
    ]
    writeMessages(dir, seeded)

    const res = await app.request(errorsUrl(first), { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { removed: number; messages: MessageRecord[] }
    expect(body.removed).toBe(1)
    expect(body.messages).toEqual(seeded.filter((m) => !(m.role === 'system' && m.at === first)))
    expect(readMessages(dir)).toEqual(body.messages)

    // 再点一次同样的 ×：记录已经不在了，给 404，文件不动。
    const again = await app.request(errorsUrl(first), { method: 'DELETE' })
    expect(again.status).toBe(404)
    expect(await again.json()).toEqual({ error: '这条错误已经不存在了' })
    expect(readMessages(dir)).toEqual(body.messages)
  })

  it('at 对不上任何错误时不删别的记录', async () => {
    const seeded: MessageRecord[] = [
      { role: 'director', turn: 0, at: '2026-12-01T10:00:00.000Z', text: '敲门' },
      { role: 'system', at: '2026-12-01T10:00:02.000Z', kind: 'error', text: '错误' },
    ]
    writeMessages(dir, seeded)

    const res = await app.request(errorsUrl('2026-12-01T00:00:00.000Z'), { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(readMessages(dir)).toEqual(seeded)
  })

  it('没有系统错误时清空是空操作', async () => {
    const seeded: MessageRecord[] = [
      { role: 'director', turn: 0, at: '2026-12-01T10:00:00.000Z', text: '敲门' },
      { role: 'narrative', turn: 0, at: '2026-12-01T10:00:01.000Z', text: '门开了。' },
    ]
    writeMessages(dir, seeded)

    const res = await app.request(errorsUrl(), { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, removed: 0, messages: seeded })
    expect(readMessages(dir)).toEqual(seeded)
  })

  it('失败后只剩大纲时，清掉错误仍能删掉这条大纲', async () => {
    writeMessages(dir, [
      { role: 'director', turn: 0, at: '2026-12-01T10:00:00.000Z', text: '第一幕' },
      { role: 'system', at: '2026-12-01T10:00:01.000Z', kind: 'error', text: '失败' },
    ])
    expect((await app.request(errorsUrl(), { method: 'DELETE' })).status).toBe(200)
    const del = await app.request(`/api/sessions/${sessionId}/turns/0${q(root)}`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(readMessages(dir)).toEqual([])
  })

  it('缺 workspace 400，会话不存在 404', async () => {
    const noWorkspace = await app.request(`/api/sessions/${sessionId}/errors`, { method: 'DELETE' })
    expect(noWorkspace.status).toBe(400)
    const missing = await app.request(`/api/sessions/no-such-session/errors${q(root)}`, {
      method: 'DELETE',
    })
    expect(missing.status).toBe(404)
  })
})
