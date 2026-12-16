import { afterEach, describe, expect, it } from 'vitest'
import { setLlmRunner, type LlmParams } from '../lib/llm'
import {
  generateNextOptions,
  generateTurnExtras,
  parseOptions,
  presentCastNames,
  setTurnExtrasRunner,
  statusLinesOf,
} from '../lib/options'
import type { StatusValue } from '../lib/status'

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

function userOf(params: LlmParams | undefined): string {
  return params?.messages.find((message) => message.role === 'user')?.content ?? ''
}

const statusByName: Record<string, StatusValue[]> = {
  黄蓉: [{ name: '心境', value: '强撑遮掩' }],
  程英: [{ name: '起疑度', value: '暗察端倪' }],
}

describe('选项调用只演在场角色', () => {
  it('presentCastNames 只挑出正文写到的人', () => {
    expect(presentCastNames(['黄蓉', '郭靖', '程英'], '黄蓉迈进前堂，郭靖伸手扶住她。')).toEqual([
      '黄蓉',
      '郭靖',
    ])
    expect(presentCastNames(['黄蓉', '黄蓉', ''], '黄蓉')).toEqual(['黄蓉'])
    expect(presentCastNames(['程英'], '门轴响了一声。')).toEqual([])
  })

  it('statusLinesOf 传在场名单后不再列出不在场的人', () => {
    expect(statusLinesOf(statusByName, ['黄蓉'])).toBe('黄蓉：心境（强撑遮掩）')
    // 不传名单时保持原行为，给状态视图/旧调用用。
    expect(statusLinesOf(statusByName)).toContain('程英：起疑度（暗察端倪）')
  })

  it('自动 extras：记忆摘要在前，在场名单与过滤后的状态行进 user', async () => {
    const seen = capture('{"options":[],"status":[]}')
    await generateTurnExtras({
      recent: '黄蓉迈进前堂，郭靖伸手扶住她。',
      presentNames: ['黄蓉', '郭靖'],
      absentNames: ['程英'],
      memory: '回合 1–1：黄蓉在燕居堂与吕文德私会，事后强撑遮掩。',
      statusLines: statusLinesOf(statusByName, ['黄蓉', '郭靖']),
      agentMd: '',
      model: 'm',
    })

    const user = userOf(seen[0])
    expect(user).toContain('【更早情节（摘要）】')
    expect(user).toContain('黄蓉在燕居堂与吕文德私会')
    expect(user).toContain('【本回合在场角色】')
    expect(user).toContain('黄蓉、郭靖')
    expect(user).toContain('黄蓉：心境（强撑遮掩）')
    // 程英这一回合没出场：只进「不在场角色」禁区名单，状态行不能带她的条目。
    expect(user).toContain('【不在场角色】')
    expect(user).toContain('程英')
    expect(user).not.toContain('起疑度')
    expect(user.indexOf('【更早情节（摘要）】')).toBeLessThan(user.indexOf('【最近剧情】'))
  })

  it('手动换一批：同样注入记忆与在场名单，状态行不含不在场角色', async () => {
    const seen = capture('{"options":["甲","乙","丙"]}')
    const result = await generateNextOptions({
      outline: '有人敲门。',
      passage: '黄蓉迈进前堂，郭靖伸手扶住她。',
      presentNames: ['黄蓉', '郭靖'],
      absentNames: ['程英'],
      memory: '回合 1–1：前情摘要。',
      statusLines: statusLinesOf(statusByName, ['黄蓉', '郭靖']),
      perspective: '第三人称限知',
      previous: ['旧选项甲'],
      agentMd: '',
      model: 'm',
    })

    expect(result.options).toEqual(['甲', '乙', '丙'])
    const user = userOf(seen[0])
    expect(user).toContain('【更早情节（摘要）】')
    expect(user).toContain('前情摘要')
    expect(user).toContain('【本回合在场角色】')
    expect(user).toContain('【不在场角色】')
    expect(user).toContain('【上一批选项')
    expect(user).not.toContain('起疑度')
    const system = seen[0]?.messages.find((message) => message.role === 'system')?.content ?? ''
    expect(system).toContain('真实意图')
    expect(system).toContain('托词')
  })

  it('手动换一批：正文超过 1200 字时开头也进 user，动机不被切掉', async () => {
    const seen = capture('{"options":["甲","乙","丙","丁"]}')
    const head = '开头标记：黄蓉对镜理了理鬓发。'
    const filler = '她慢慢收拾着箱笼。'.repeat(150)
    const tail = '结尾标记：郭芙在门外唤她。'
    await generateNextOptions({
      outline: '有人敲门。',
      passage: `${head}${filler}${tail}`,
      statusLines: '',
      perspective: '第三人称限知',
      agentMd: '',
      model: 'm',
    })

    const user = userOf(seen[0])
    expect(user).toContain('【最后一回合的情节】')
    // 1200 字截断时开头标记在范围外：能出现即说明全文进了 prompt。
    expect(user).toContain(head)
    expect(user).toContain(tail)
  })

  it('自动 extras：正文超过 2400 字时整段进 user，结尾不被截掉', async () => {
    const seen = capture('{"options":[],"status":[]}')
    const head = '黄蓉迈进前堂。'.repeat(400)
    const tail = '郭靖在廊下等她，说了一句收尾的话。'
    await generateTurnExtras({
      recent: `${head}${tail}`,
      statusLines: '',
      agentMd: '',
      model: 'm',
    })

    const user = userOf(seen[0])
    expect(user).toContain('黄蓉迈进前堂。')
    // 2400 字截断时这句在范围外：能出现即说明全文进了 prompt。
    expect(user).toContain(tail)
  })
})

describe('四条选项与跳跃要求', () => {
  function systemOf(params: LlmParams | undefined): string {
    return params?.messages.find((message) => message.role === 'system')?.content ?? ''
  }

  it('自动 extras 的提示词要求四条，且至少一条跳到后续场景', async () => {
    const seen = capture('{"options":[],"status":[]}')
    await generateTurnExtras({ recent: '黄蓉迈进前堂。', statusLines: '', agentMd: '', model: 'm' })

    const system = systemOf(seen[0])
    expect(system).toContain('四条')
    expect(system).toContain('至少一条')
    expect(system).toContain('第二天')
    expect(system).toContain('不能把本回合结尾正在进行的')
    expect(system).toContain('第四条')
    expect(system).toContain('真实意图')
    expect(system).toContain('托词')
  })

  it('换一批的提示词同样要求四条与一条跳跃式，并覆盖上一批的跳跃点', async () => {
    const seen = capture('{"options":["甲","乙","丙","丁"]}')
    const result = await generateNextOptions({
      outline: '有人敲门。',
      passage: '黄蓉迈进前堂。',
      statusLines: '',
      perspective: '第三人称限知',
      previous: ['两日后，黄蓉在……', '乙', '丙', '丁'],
      agentMd: '',
      model: 'm',
    })

    expect(result.options).toEqual(['甲', '乙', '丙', '丁'])
    const system = systemOf(seen[0])
    expect(system).toContain('至少一条是跳跃式')
    expect(system).toContain('换一个时间点或场景')
    expect(system).toContain('先交代那件事的结果')
    expect(system).toContain('第四条')
    expect(system).toContain('真实意图')
    expect(system).toContain('托词')
  })

  it('解析上限是四条：多给的第五条不采用', () => {
    expect(parseOptions('{"options":["一","二","三","四","五"]}')).toEqual(['一', '二', '三', '四'])
  })
})
