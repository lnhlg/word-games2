import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import app from '../app'
import { setLlmRunner, type LlmParams } from '../lib/llm'
import { setOptionsRunner } from '../lib/options'
import { readMessages, readMeta, sessionDir } from '../lib/session-fs'
import { runTurn } from '../lib/turn'

let root: string
let sessionId: string

const q = (ws: string) => `?workspace=${encodeURIComponent(ws)}`

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'word-games-turn-'))
  process.env.APP_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'word-games-app-'))
  process.env.PROVIDERS_FILE = path.join(root, 'providers.json')
  const created = await app.request(`/api/sessions${q(root)}`, { method: 'POST' })
  sessionId = ((await created.json()) as { session: { id: string } }).session.id
  // 选项生成会再调一次 LLM；这些用例只关心正文，默认关掉。
  setOptionsRunner(async () => [])
})

afterEach(() => {
  setLlmRunner(null)
  setOptionsRunner(null)
  delete process.env.PROVIDERS_FILE
  delete process.env.DEFAULT_MODEL
})

/** 可编程假 LLM：每次调用消费脚本里的一步。 */
function fakeLlm(script: Array<{ text?: string; fail?: string }>, seen?: LlmParams[]) {
  let step = 0
  return async function* (params: LlmParams) {
    seen?.push(params)
    const current = script[step] ?? { text: '（脚本结束）' }
    step += 1
    if (current.text) yield { type: 'delta' as const, text: current.text }
    if (current.fail) throw new Error(current.fail)
    yield { type: 'done' as const, finishReason: 'stop' }
  }
}

function parseSse(text: string): Array<{ type: string; [key: string]: unknown }> {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.replace(/^data:\s*/, '')) as { type: string })
}

async function postTurn(input: string, retry = false) {
  return app.request(`/api/sessions/${sessionId}/turns${q(root)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(retry ? { input, retry: true } : { input }),
  })
}

describe('POST /turns：假 LLM 驱动', () => {
  it('一条大纲 → 一次调用 → 一段情节，事件与落盘都对', async () => {
    setLlmRunner(fakeLlm([{ text: '门轴发出一声干涩的呻吟。' }]))
    const res = await postTurn('有人敲门。')
    expect(res.status).toBe(200)

    const events = parseSse(await res.text())
    expect(events.map((event) => event.type)).toEqual(['turn_start', 'delta', 'done'])
    expect(events[0].turn).toBe(0)
    expect(events[1].text).toBe('门轴发出一声干涩的呻吟。')
    expect(events[2].turn).toBe(1)

    const dir = sessionDir(root, sessionId)
    const messages = readMessages(dir)
    expect(messages[0]).toMatchObject({ role: 'director', turn: 0, text: '有人敲门。' })
    expect(messages[1]).toMatchObject({ role: 'narrative', turn: 0, text: '门轴发出一声干涩的呻吟。' })
    expect(readMeta(dir).turn).toBe(1)
  })

  it('模型报错时落一条 system error，回合号不变', async () => {
    setLlmRunner(fakeLlm([{ fail: '上游 500' }]))
    const res = await postTurn('有人敲门。')
    const events = parseSse(await res.text())
    expect(events.some((event) => event.type === 'error')).toBe(true)

    const dir = sessionDir(root, sessionId)
    const messages = readMessages(dir)
    expect(messages.at(-1)).toMatchObject({ role: 'system', kind: 'error', text: '上游 500' })
    expect(readMeta(dir).turn).toBe(0)
  })

  it('retry 复用已落盘的导演消息，不再追加一条', async () => {
    setLlmRunner(fakeLlm([{ text: '第一次写成。' }, { text: '第二次写成。' }]))
    await (await postTurn('有人敲门。')).text()
    await (await postTurn('有人敲门。', true)).text()

    const dir = sessionDir(root, sessionId)
    const messages = readMessages(dir)
    const directors = messages.filter((message) => message.role === 'director')
    const narratives = messages.filter((message) => message.role === 'narrative')
    expect(directors).toHaveLength(1)
    expect(narratives).toHaveLength(2)
    expect(readMeta(dir).turn).toBe(2)
  })

  it('生成正文时注入工作区根的 AGENTS.md', async () => {
    const seen: LlmParams[] = []
    writeFileSync(path.join(root, 'AGENTS.md'), '工作区默认规则：全文用短句。', 'utf8')
    setLlmRunner(fakeLlm([{ text: '门开了。' }], seen))
    await (await postTurn('有人敲门。')).text()

    const system = seen[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('工作区默认规则：全文用短句。')
  })

  it('切到某个模型时注入工作区 <模型名>.md，没有才回退 AGENTS.md', async () => {
    // 供应商配置里要有这个模型，否则解析会回退到默认模型。
    writeFileSync(
      process.env.PROVIDERS_FILE!,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'test',
            name: '测试供应商',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: '',
            models: [{ name: 'gemini-4-argon', efforts: [] }],
          },
        ],
        default: { providerId: 'test', model: 'gemini-4-argon', effort: null },
      }),
      'utf8',
    )
    const patched = await app.request(`/api/sessions/${sessionId}${q(root)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-argon', providerId: 'test' }),
    })
    expect(patched.status).toBe(200)
    writeFileSync(path.join(root, 'AGENTS.md'), '工作区默认规则', 'utf8')
    writeFileSync(path.join(root, 'gemini-4-argon.md'), 'Gemini 专属规则', 'utf8')

    const seen: LlmParams[] = []
    setLlmRunner(fakeLlm([{ text: '门开了。' }], seen))
    await (await postTurn('有人敲门。')).text()

    const system = seen[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('Gemini 专属规则')
    expect(system).not.toContain('工作区默认规则')
  })

  it('空大纲返回 400', async () => {
    setLlmRunner(fakeLlm([{ text: '不该被调用' }]))
    expect((await postTurn('   ')).status).toBe(400)
  })

  it('中断时保留半截情节并标记 interrupted', async () => {
    const dir = sessionDir(root, sessionId)
    const meta = readMeta(dir)
    const controller = new AbortController()
    setLlmRunner(async function* () {
      yield { type: 'delta' as const, text: '门轴发出一声' }
      controller.abort()
      yield { type: 'done' as const }
    })

    await runTurn({
      dir,
      meta,
      agentMd: '',
      cast: [],
      memories: [],
      history: [],
      outline: '有人敲门。',
      signal: controller.signal,
      emit: () => {},
    })

    const messages = readMessages(dir)
    expect(messages.at(-1)).toMatchObject({
      role: 'narrative',
      turn: 0,
      interrupted: true,
      text: '门轴发出一声',
    })
    expect(readMeta(dir).turn).toBe(1)
  })
})

describe('POST /turns/continue：接着写被打断的半截', () => {
  /** 用一次中断把半截正文落进第一回合：回合号前进一格，记录标 interrupted。 */
  async function leaveHalfWritten(text: string) {
    const dir = sessionDir(root, sessionId)
    const meta = readMeta(dir)
    const controller = new AbortController()
    setLlmRunner(async function* () {
      yield { type: 'delta' as const, text }
      controller.abort()
      yield { type: 'done' as const }
    })
    await runTurn({
      dir,
      meta,
      agentMd: '',
      cast: [],
      memories: [],
      history: [],
      outline: '有人敲门。',
      signal: controller.signal,
      emit: () => {},
    })
  }

  function postContinue() {
    return app.request(`/api/sessions/${sessionId}/turns/continue${q(root)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
  }

  it('只把新增部分推给界面，落盘时与半截拼成一条完整正文', async () => {
    await leaveHalfWritten('门轴发出一声')
    setLlmRunner(fakeLlm([{ text: '干涩的呻吟，沈砚抬起头。' }]))

    const res = await postContinue()
    expect(res.status).toBe(200)
    const events = parseSse(await res.text())
    expect(events.map((event) => event.type)).toEqual(['turn_start', 'delta', 'done'])
    expect(events[0].turn).toBe(0)
    expect(events[1].text).toBe('干涩的呻吟，沈砚抬起头。')
    expect(events[2].turn).toBe(1)

    const dir = sessionDir(root, sessionId)
    const messages = readMessages(dir)
    const narratives = messages.filter((message) => message.role === 'narrative')
    expect(narratives).toHaveLength(1)
    expect(narratives[0]).toMatchObject({
      turn: 0,
      text: '门轴发出一声干涩的呻吟，沈砚抬起头。',
    })
    expect(narratives[0]).not.toHaveProperty('interrupted')
    // 续写不新开回合，回合号不变，也不重复写导演大纲。
    expect(readMeta(dir).turn).toBe(1)
    expect(messages.filter((message) => message.role === 'director')).toHaveLength(1)
  })

  it('prompt 带上半截正文与续写要求，不出现重写要求段', async () => {
    await leaveHalfWritten('门轴发出一声')
    const seen: LlmParams[] = []
    setLlmRunner(fakeLlm([{ text: '干涩的呻吟。' }], seen))
    await (await postContinue()).text()

    const user = seen[0]?.messages.find((message) => message.role === 'user')?.content ?? ''
    expect(user).toContain('【本回合大纲】')
    expect(user).toContain('有人敲门。')
    expect(user).toContain('【已写好的部分】')
    expect(user).toContain('门轴发出一声')
    expect(user).toContain('【续写要求】')
    expect(user).not.toContain('【重写要求】')
  })

  it('续写写完后照常生成后续选项并落盘', async () => {
    await leaveHalfWritten('门轴发出一声')
    setLlmRunner(fakeLlm([{ text: '干涩的呻吟。' }]))
    setOptionsRunner(async () => ['沈砚推门出去', '门外没有人', '灯灭了'])

    const events = parseSse(await (await postContinue()).text())
    expect(events.find((event) => event.type === 'next_options')).toMatchObject({
      turn: 0,
      options: ['沈砚推门出去', '门外没有人', '灯灭了'],
    })

    const narratives = readMessages(sessionDir(root, sessionId)).filter(
      (message) => message.role === 'narrative',
    )
    expect(narratives[0]).toMatchObject({ nextOptions: ['沈砚推门出去', '门外没有人', '灯灭了'] })
  })

  it('已经写完的回合不能接着写，返回 400', async () => {
    setLlmRunner(fakeLlm([{ text: '门开了。' }]))
    await (await postTurn('有人敲门。')).text()

    const res = await postContinue()
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('已经写完')
  })

  it('只留下大纲、没有正文的回合不能接着写，返回 400', async () => {
    setLlmRunner(fakeLlm([{ fail: '上游 500' }]))
    await (await postTurn('有人敲门。')).text()

    const res = await postContinue()
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('还没有落盘的正文')
  })

  it('续写又被中断：新增部分拼进半截，仍可再接着写', async () => {
    await leaveHalfWritten('门轴发出一声')
    const dir = sessionDir(root, sessionId)
    const meta = readMeta(dir)
    const controller = new AbortController()
    setLlmRunner(async function* () {
      yield { type: 'delta' as const, text: '干涩的呻吟，' }
      controller.abort()
      yield { type: 'done' as const }
    })

    await runTurn({
      dir,
      meta,
      agentMd: '',
      cast: [],
      memories: [],
      history: [],
      outline: '有人敲门。',
      turn: 0,
      reuseOutline: true,
      continueFrom: '门轴发出一声',
      signal: controller.signal,
      emit: () => {},
    })

    const narratives = readMessages(dir).filter((message) => message.role === 'narrative')
    expect(narratives).toHaveLength(1)
    expect(narratives[0]).toMatchObject({
      turn: 0,
      interrupted: true,
      text: '门轴发出一声干涩的呻吟，',
    })
    expect(readMeta(dir).turn).toBe(1)

    // 还是最后一回合，可以再点一次接着写。
    setLlmRunner(fakeLlm([{ text: '沈砚抬起头。' }]))
    const res = await postContinue()
    expect(res.status).toBe(200)
    await res.text()
    const finished = readMessages(dir).filter((message) => message.role === 'narrative')
    expect(finished[0]).toMatchObject({
      text: '门轴发出一声干涩的呻吟，沈砚抬起头。',
    })
    expect(finished[0]).not.toHaveProperty('interrupted')
  })

  it('续写没拿到新内容时保留半截，提示再试一次', async () => {
    await leaveHalfWritten('门轴发出一声')
    setLlmRunner(fakeLlm([{}]))

    const events = parseSse(await (await postContinue()).text())
    expect(events.some((event) => event.type === 'error')).toBe(true)

    const narratives = readMessages(sessionDir(root, sessionId)).filter(
      (message) => message.role === 'narrative',
    )
    expect(narratives[0]).toMatchObject({ text: '门轴发出一声', interrupted: true })
  })
})

describe('选项生成也注入工作区规则', () => {
  /** 把会话切到指定模型：供应商配置里要有它，否则解析会回退默认模型。 */
  async function useModel(model: string) {
    writeFileSync(
      process.env.PROVIDERS_FILE!,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'test',
            name: '测试供应商',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: '',
            models: [{ name: model, efforts: [] }],
          },
        ],
        default: { providerId: 'test', model, effort: null },
      }),
      'utf8',
    )
    const patched = await app.request(`/api/sessions/${sessionId}${q(root)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, providerId: 'test' }),
    })
    expect(patched.status).toBe(200)
  }

  /** 先把第一回合的正文写出来；extras 被 beforeEach 的选项接缝挡掉，不调 LLM。 */
  async function writeFirstTurn() {
    setLlmRunner(fakeLlm([{ text: '门轴发出一声干涩的呻吟。' }]))
    await (await postTurn('有人敲门。')).text()
  }

  function postOptions(turn = 0) {
    return app.request(`/api/sessions/${sessionId}/turns/${turn}/options${q(root)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
  }

  const systemOf = (params: LlmParams | undefined) =>
    params?.messages.find((message) => message.role === 'system')?.content ?? ''

  it('手动换一批：有模型专属文件时注入它，不注入 AGENTS.md', async () => {
    await useModel('gemini-4-argon')
    writeFileSync(path.join(root, 'AGENTS.md'), '工作区默认规则', 'utf8')
    writeFileSync(path.join(root, 'gemini-4-argon.md'), 'Gemini 专属规则', 'utf8')
    await writeFirstTurn()

    const seen: LlmParams[] = []
    setLlmRunner(fakeLlm([{ text: '{"options":["甲","乙","丙"]}' }], seen))
    setOptionsRunner(null)

    const res = await postOptions(0)
    expect(res.status).toBe(200)

    const system = systemOf(seen[0])
    expect(system).toContain('Gemini 专属规则')
    expect(system).not.toContain('工作区默认规则')
  })

  it('手动换一批：没有模型专属文件时回退 AGENTS.md', async () => {
    writeFileSync(path.join(root, 'AGENTS.md'), '工作区默认规则', 'utf8')
    await writeFirstTurn()

    const seen: LlmParams[] = []
    setLlmRunner(fakeLlm([{ text: '{"options":["甲","乙","丙"]}' }], seen))
    setOptionsRunner(null)

    const res = await postOptions(0)
    expect(res.status).toBe(200)
    expect(systemOf(seen[0])).toContain('工作区默认规则')
  })

  it('自动 extras：正文后那次调用也按模型注入规则', async () => {
    await useModel('gemini-4-argon')
    writeFileSync(path.join(root, 'AGENTS.md'), '工作区默认规则', 'utf8')
    writeFileSync(path.join(root, 'gemini-4-argon.md'), 'Gemini 专属规则', 'utf8')
    setOptionsRunner(null)

    const seen: LlmParams[] = []
    setLlmRunner(
      fakeLlm(
        [
          { text: '门开了。' },
          { text: '{"options":["甲","乙","丙"],"status":[]}' },
        ],
        seen,
      ),
    )
    await (await postTurn('有人敲门。')).text()

    expect(seen).toHaveLength(2)
    const extrasSystem = systemOf(seen[1])
    expect(extrasSystem).toContain('Gemini 专属规则')
    expect(extrasSystem).not.toContain('工作区默认规则')
  })
})
