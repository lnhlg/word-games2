import { afterEach, describe, expect, it } from 'vitest'
import { setLlmRunner, type LlmParams } from '../lib/llm'
import { generateNextOptions, generateTurnExtras, setTurnExtrasRunner } from '../lib/options'

afterEach(() => {
  setLlmRunner(null)
  setTurnExtrasRunner(null)
})

/** 假 LLM：记下这次调用的参数，回一段固定文本。 */
function capture(reply: string): LlmParams[] {
  const seen: LlmParams[] = []
  setLlmRunner(async function* (params) {
    seen.push(params)
    yield { type: 'delta' as const, text: reply }
    yield { type: 'done' as const }
  })
  return seen
}

function systemOf(params: LlmParams | undefined): string {
  return params?.messages.find((message) => message.role === 'system')?.content ?? ''
}

describe('选项生成也注入工作区规则', () => {
  it('自动 extras：system 里有工作区规则，且规则在任务说明之前', async () => {
    const seen = capture('{"options":["一","二","三"],"status":[]}')
    await generateTurnExtras({
      recent: '正文结尾',
      statusLines: '',
      agentMd: '工作区规则：全文用短句。',
      model: 'm',
    })

    const system = systemOf(seen[0])
    expect(system).toContain('工作区规则：全文用短句。')
    expect(system.indexOf('工作区规则：全文用短句。')).toBeLessThan(
      system.indexOf('分场编剧兼场记'),
    )
    expect(system).toContain('只输出 JSON')
  })

  it('自动 extras：没有规则时 system 只有原来的 EXTRAS_PROMPT', async () => {
    const seen = capture('{"options":[],"status":[]}')
    await generateTurnExtras({ recent: '正文结尾', statusLines: '', agentMd: '', model: 'm' })

    const system = systemOf(seen[0])
    expect(system.startsWith('你是这场戏的分场编剧兼场记')).toBe(true)
    expect(system.trim()).toBe(system)
  })

  it('手动换一批：system 里有工作区规则，规则在任务说明之前', async () => {
    const seen = capture('{"options":["甲","乙","丙"]}')
    const result = await generateNextOptions({
      outline: '有人敲门。',
      passage: '门轴发出一声干涩的呻吟。',
      statusLines: '',
      perspective: '第三人称限知',
      agentMd: '模型专属规则：只写白天。',
      model: 'm',
    })

    expect(result.options).toEqual(['甲', '乙', '丙'])
    const system = systemOf(seen[0])
    expect(system).toContain('模型专属规则：只写白天。')
    expect(system.indexOf('模型专属规则：只写白天。')).toBeLessThan(
      system.indexOf('你是这场戏的分场编剧'),
    )
    expect(system).toContain('只输出 JSON')
  })

  it('手动换一批：没有规则时 system 只有原来的 OPTIONS_PROMPT', async () => {
    const seen = capture('{"options":["甲"]}')
    await generateNextOptions({
      outline: '',
      passage: '结尾',
      statusLines: '',
      perspective: '',
      agentMd: '',
      model: 'm',
    })

    const system = systemOf(seen[0])
    expect(system.startsWith('你是这场戏的分场编剧')).toBe(true)
    expect(system.trim()).toBe(system)
  })
})
