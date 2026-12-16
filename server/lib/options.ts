import { getLlmRunner } from './llm'
import type { ChatMessage } from './prompt'
import { MAX_STATUS_ITEMS, type AiStatusInput, type StatusValue } from './status'
import type { StatusItem } from './session-fs'

/**
 * 正文写完后的一次轻量调用，同时产出两样东西：
 * 4 条后续剧情选项 + 角色状态更新（其中至少一条允许跳到后续场景）。
 * 合并的理由与降级策略见 docs/adr/0002-character-status.md。
 */
export interface TurnExtras {
  options: string[]
  status: AiStatusInput
}

export type ExtrasRunner = (args: { recent: string; statusLines: string }) => Promise<TurnExtras>

let override: ExtrasRunner | null = null

/** 测试接缝：注入确定的选项与状态，或注入空结果关闭生成。 */
export function setTurnExtrasRunner(fn: ExtrasRunner | null): void {
  override = fn
}

/** 旧接缝：只关心选项的测试可以继续用它。 */
export function setOptionsRunner(fn: ((recent: string) => Promise<string[]>) | null): void {
  override = fn ? async ({ recent }) => ({ options: await fn(recent), status: {} }) : null
}

/** 一场戏之后最多给四条候选；提示词要求其中至少一条是时间/场景跳跃。 */
export const OPTION_COUNT = 4

/**
 * 状态行给选项/状态那次调用看：`沈砚：好感度（35）、被怀疑（是）`。
 * 自动 extras 与单独重生成选项共用同一份措辞。
 *
 * `present` 给定时只列这些角色——状态表是「本场有状态的人」，不等于
 * 「此刻在场的人」；不在场的人即使还留在表里，也不该被当成可演的角色。
 */
export function statusLinesOf(
  byName: Record<string, StatusValue[]>,
  present?: Iterable<string>,
): string {
  const allowed = present ? new Set(present) : null
  return Object.entries(byName)
    .filter(([name, values]) => values.length > 0 && (!allowed || allowed.has(name)))
    .map(
      ([name, values]) =>
        `${name}：${values.map((value) => `${value.name}（${value.value || '未定'}）`).join('、')}`,
    )
    .join('\n')
}

/**
 * 从本场演员名单里挑出本回合正文写到的人。
 * 选项只能从这些人的处境往外长；正文没写到的角色，即使状态表里还有条目，
 * 也不该在选项里凭空出场。
 */
export function presentCastNames(names: string[], text: string): string[] {
  return [...new Set(names)].filter((name) => name.trim() && text.includes(name))
}

function sliceJson(text: string): string | null {
  const objectStart = text.indexOf('{')
  const arrayStart = text.indexOf('[')
  const start =
    objectStart >= 0 && (arrayStart < 0 || objectStart < arrayStart) ? objectStart : arrayStart
  if (start < 0) return null
  const end = text.lastIndexOf(text[start] === '{' ? '}' : ']')
  return end > start ? text.slice(start, end + 1) : null
}

/** 去掉选项首尾的引号/书名号；只在成对时剥，避免误伤正文里的对话。 */
function stripOuterQuotes(value: string): string {
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ["'", "'"],
  ]
  for (const [open, close] of pairs) {
    if (value.length > 2 && value.startsWith(open) && value.endsWith(close)) {
      return value.slice(open.length, value.length - close.length).trim()
    }
  }
  return value
}

function cleanOption(value: unknown): string {
  return stripOuterQuotes(String(value).trim())
}

/** 模型按 JSON 输出时的解析：`{"options":[...]}` 与裸数组都认。 */
function parseOptionsFromJson(text: string): string[] {
  const json = sliceJson(text)
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as unknown
    const raw = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null
        ? (parsed as { options?: unknown }).options
        : null
    if (!Array.isArray(raw)) return []
    return raw
      .map(cleanOption)
      .filter((option) => option.length > 0)
      .slice(0, OPTION_COUNT)
  } catch {
    return []
  }
}

const LINE_PREFIX = /^(?:[-*•·]|\d+[.、)）]|第[一二三]条[:：]?)\s*/

/** 像一条选项的短句：太短是标题、太长是解释段落。 */
function isPlausible(value: string): boolean {
  return value.length >= 6 && value.length <= 80
}

/**
 * 模型没按 JSON 输出时的兜底：优先收带编号/项目符号的行；
 * 没有前缀时，只有整段恰好是几行并列短句才认，宁缺毋滥。
 */
function parseOptionsFromLines(text: string): string[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'))

  const prefixed = lines
    .map((line) => (LINE_PREFIX.test(line) ? cleanOption(line.replace(LINE_PREFIX, '')) : ''))
    .filter(isPlausible)
  if (prefixed.length >= 2) return prefixed.slice(0, OPTION_COUNT)

  const plain = lines
    .filter((line) => !line.endsWith('：') && !line.endsWith(':'))
    .map(cleanOption)
    .filter(isPlausible)
  return plain.length >= 3 ? plain.slice(0, OPTION_COUNT) : []
}

/**
 * 从模型输出里抠出 options 数组；先按 JSON 解析，失败再按行兜底。
 * JSON 可能被代码块或解释文字包住，也可能被截断。
 */
export function parseOptions(text: string): string[] {
  const fromJson = parseOptionsFromJson(text)
  if (fromJson.length) return fromJson
  return parseOptionsFromLines(text)
}

type RawEntry = Record<string, unknown>

function entriesOf(value: unknown): RawEntry[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is RawEntry => typeof entry === 'object' && entry !== null)
}

function pickStatus(value: unknown): AiStatusInput {
  const status: AiStatusInput = {}
  const changes = entriesOf(value)
    .map((entry) => ({
      character: String(entry.character ?? '').trim(),
      item: String(entry.item ?? '').trim(),
      value: String(entry.value ?? '').trim(),
      basis: String(entry.basis ?? '').trim(),
    }))
    .filter((entry) => entry.character && entry.item && entry.value)
  if (changes.length) status.changes = changes
  return status
}

function pickNewItems(value: unknown): AiStatusInput['newItems'] {
  if (!Array.isArray(value)) return undefined
  const items = entriesOf(value)
    .map((entry) => ({
      character: String(entry.character ?? '').trim(),
      item: String(entry.item ?? '').trim(),
      value: String(entry.value ?? '').trim(),
      note: String(entry.note ?? '').trim(),
      basis: String(entry.basis ?? '').trim(),
    }))
    .filter((entry) => entry.character && entry.item && entry.value)
  return items.length ? items : undefined
}

/**
 * 按字段降级：整体 JSON 解析失败就两者都不要；
 * 解析成功但某个字段类型不对，只丢那一个字段。
 */
export function parseTurnExtras(text: string): TurnExtras {
  const json = sliceJson(text)
  if (!json) return { options: [], status: {} }
  let parsed: { options?: unknown; status?: unknown; newItems?: unknown }
  try {
    parsed = JSON.parse(json) as typeof parsed
  } catch {
    return { options: [], status: {} }
  }
  const status: AiStatusInput = {
    ...pickStatus(parsed.status),
  }
  const newItems = pickNewItems(parsed.newItems)
  if (newItems) status.newItems = newItems

  const options = Array.isArray(parsed.options)
    ? parsed.options
        .map((option) => String(option).trim())
        .filter((option) => option.length > 0)
        .slice(0, OPTION_COUNT)
    : []
  return { options, status }
}

const EXTRAS_PROMPT = `你是这场戏的分场编剧兼场记。读本回合的完整剧情，做两件事。

一、替导演想四条接下来可以怎么演的候选大纲：每条是导演口吻的一句指令，10~30 字，方向彼此不同（冲突升级、新信息、关系变化等），不写正文，不解释。其中至少一条要把剧情往前跳，但不能把本回合结尾正在进行的动作、对话或赴约直接跳过：如果结尾停在人物正要去做某事、话说到一半或冲突一触即发，这条要先交代那件事的结果（如「当夜私会之后，黄蓉连着两日心神不宁」），再跳到第二天、几天后或别的场景；只有结尾已经落在一个可以暂停的节点，才能直接跳。跳跃这条要在开头点明时间或地点的变化，并交代它从刚才的哪件事、哪个人物长出来，不能与已发生的情节毫无关联。其余三条紧跟本回合的结尾。先分清人物的真实意图与对别人说的托词：台词里说的去向、理由可能是谎言、敷衍或应酬，不要把它当成事实；先从前文的准备动作、内心描写与记忆摘要判断人物真正要去做什么、见谁，选项要推进这件事本身，旁人的怀疑、跟踪、查问只能作为副线或阻碍。只能让【本回合在场角色】里的人出场；【不在场角色】不得出场、说话，也不得由在场角色转述他们的话或编造与他们的互动；要让别人出现，须写明对方此刻主动到场。

二、更新在场角色的状态值（【当前状态】会给出每位在场角色有哪些条目、现在是多少）：
- status 只能改已经列出的条目名；剧情里冒出新的维度时放进 newItems，并给出此刻的取值与一句说明。
- 值用几个字的短词，不要长句、不要在值里写解释。
- 每一项变化都要给一句依据，说明剧情里哪一处让它变了；没有依据的不要改。
- 状态没变就返回空数组，不要为了填满而编造变化。

只输出 JSON：
{"options":["第一条","第二条","第三条","第四条"],"status":[{"character":"角色名","item":"条目名","value":"新值","basis":"一句依据"}],"newItems":[{"character":"角色名","item":"条目名","value":"此刻的取值","note":"这一项看什么","basis":"一句依据"}]}`

/**
 * 选项调用也吃工作区规则（与正文一致，按模型 `<模型名>.md` 优先、AGENTS.md 兜底）。
 * 规则在前，任务说明与 JSON 格式在后：几千字的规则放在末尾会把格式要求淹没。
 */
function systemPrompt(task: string, agentMd: string): string {
  return [agentMd.trim(), task].filter(Boolean).join('\n\n')
}

export interface GenerateExtrasArgs {
  recent: string
  /** 每角色一行：`名字：条目（值）、条目（值）`；空串表示这场戏没启用角色状态。 */
  statusLines: string
  /** 本回合正文写到的人；给定时选项只能从这些人展开。 */
  presentNames?: string[]
  /** 本场演员里本回合没写到的角色；给定时不得让他们出场或被转述。 */
  absentNames?: string[]
  /** 更早情节摘要；给定时放在最前，帮模型理解前情。 */
  memory?: string
  /** 工作区规则（按模型二选一，见 agent-md.ts）；空串表示没有可注入的规则。 */
  agentMd: string
  model: string
  baseUrl?: string
  apiKey?: string
}

/** 生成选项与状态更新；任何失败都返回空结果，不影响正文。 */
export async function generateTurnExtras(args: GenerateExtrasArgs): Promise<TurnExtras> {
  if (override) return override({ recent: args.recent, statusLines: args.statusLines })
  const user = [
    args.memory ? `【更早情节（摘要）】\n${args.memory}` : '',
    `【最近剧情】\n${args.recent}`,
    args.presentNames?.length
      ? `【本回合在场角色】\n${args.presentNames.join('、')}。只让这些角色出场。`
      : '',
    args.absentNames?.length
      ? `【不在场角色】\n${args.absentNames.join('、')}。不要让他们出场、说话，也不要让在场角色转述他们的话或编造与他们的互动；要让他们出现，须写明对方此刻主动到场。`
      : '',
    args.statusLines ? `【当前状态】\n${args.statusLines}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(EXTRAS_PROMPT, args.agentMd) },
    { role: 'user', content: user },
  ]
  let text = ''
  try {
    for await (const chunk of getLlmRunner()({
      model: args.model,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      messages,
    })) {
      if (chunk.type === 'delta' && chunk.text) text += chunk.text
      if (chunk.type === 'done') break
    }
  } catch {
    return { options: [], status: {} }
  }
  return parseTurnExtras(text)
}

// —— 单独重生成后续选项：不写正文、不动状态，只换这一回合末尾的四条候选 ——

const OPTIONS_PROMPT = `你是这场戏的分场编剧。读最后一回合的大纲、情节、本回合在场角色与他们的状态，替导演想四条「接下来可以怎么演」的候选大纲。

要求：
- 每条是导演口吻的一句指令，10~30 字。其中三条从这一回合情节的结尾接着往下写，第一条尤其要贴着最后那个动作、那句话或那个悬念走，不要重写已经发生的事。
- 四条里至少一条是跳跃式：跳过紧接着的那一小段，跳到第二天、几天后或别的场景；但不能把这一回合结尾正在进行的动作、对话或赴约直接跳过——若结尾停在动作中途，这条要先交代那件事的结果（如「当夜私会之后，黄蓉连着两日心神不宁」），再跳到后面；这条开头要点明时间或地点的变化（如「两日后，黄蓉在…」），并交代它从刚才的哪件事、哪个人物长出来，不能与已发生的情节毫无关联。看不清结尾是否已落下时，按「先交代结果再跳」处理。
- 四条方向彼此不同（冲突升级、新信息、关系变化、视角切换、时间跳跃等）；不要写成同一件事的几种说法。
- 只能让【本回合在场角色】里的人出场；【不在场角色】不得出场、说话，也不得由在场角色转述他们的话或编造与他们的互动；要让别人出现，须写明对方此刻主动到场。
- 先分清人物的真实意图与对别人说的托词：台词里说的去向、理由可能是谎言、敷衍或应酬，不要把它当成事实；先从前文的准备动作、内心描写与记忆摘要判断人物真正要去做什么、见谁，四条里至少两条要写这件事本身，旁人的怀疑、跟踪、查问只能作为副线或阻碍。
- 若给出【导演的想法】，四条都朝这个想法展开；但不要违背已经发生的情节，也不要在一条选项里塞进太多转折。
- 若给出【上一批选项】，四条都要换不同的方向；跳跃那一条也换一个时间点或场景。
- 不写正文、不解释、不要编号前缀。
- 只输出 JSON（不要用代码块或反引号包住，不要任何前后说明）：{"options":["第一条","第二条","第三条","第四条"]}`

export interface NextOptionsArgs {
  /** 最后一回合的导演大纲。 */
  outline: string
  /** 最后一回合的情节全文：动机往往在开头（换衣、收拾、内心独白），只给结尾会把它剪掉。 */
  passage: string
  /** 每角色一行当前状态；空串表示这场戏没启用角色状态。 */
  statusLines: string
  /** 本回合正文写到的人；给定时选项只能从这些人展开。 */
  presentNames?: string[]
  /** 本场演员里本回合没写到的角色；给定时不得让他们出场或被转述。 */
  absentNames?: string[]
  /** 更早情节摘要；给定时放在最前，帮模型理解前情。 */
  memory?: string
  /** 本场的叙述视角。 */
  perspective: string
  /** 这一回合已有的一批选项；重新生成时给模型看，要求换个方向。 */
  previous?: string[]
  /** 导演这次想往哪个方向走；空表示不限定。 */
  idea?: string
  /** 工作区规则（按模型二选一，见 agent-md.ts）；空串表示没有可注入的规则。 */
  agentMd: string
  model: string
  baseUrl?: string
  apiKey?: string
}

/** 模型拒绝时的常见开头；命中就不再重试，免得白跑一次。 */
const REFUSAL_MARKERS = [
  '我无法',
  '我不能',
  '无法协助',
  '不能协助',
  '无法完成',
  '无法满足',
  '无法提供',
  '无法生成',
  '无法帮',
  "i can't",
  'i cannot',
  "i'm unable",
  'i am unable',
  'unable to assist',
  "i won't",
  'i will not',
]

/**
 * 模型这次是在拒绝，而不是格式跑偏。
 * 拒绝文案常按行写，行兜底可能把它误当选项，所以要在解析之前判。
 */
export function looksLikeRefusal(text: string): boolean {
  const head = text.trim().toLowerCase().slice(0, 160)
  if (!head) return false
  return REFUSAL_MARKERS.some((marker) => head.includes(marker.toLowerCase()))
}

export interface NextOptionsResult {
  options: string[]
  /** 模型明确拒绝时为它给出的原话（截断）；正常失败为 null。 */
  refusal: string | null
}

/**
 * 为最后一回合单独生成四条后续选项。
 * 测试接缝复用 setTurnExtrasRunner / setOptionsRunner（只取其中的 options）。
 * 模型拒绝时立刻返回，不再重试；结果为空由路由决定报错。
 */
export async function generateNextOptions(args: NextOptionsArgs): Promise<NextOptionsResult> {
  if (override) {
    const result = await override({ recent: args.passage, statusLines: args.statusLines })
    return { options: result.options, refusal: null }
  }

  const previous = (args.previous ?? []).filter((option) => option.trim())
  const idea = args.idea?.trim()
  const user = [
    args.memory ? `【更早情节（摘要）】\n${args.memory}` : '',
    `【本场视角】\n${args.perspective.trim() || '第三人称限知'}`,
    `【最后一回合的大纲】\n${args.outline.trim() || '（没有记录）'}`,
    `【最后一回合的情节】\n${args.passage}`,
    args.presentNames?.length
      ? `【本回合在场角色】\n${args.presentNames.join('、')}。只让这些角色出场。`
      : '',
    args.absentNames?.length
      ? `【不在场角色】\n${args.absentNames.join('、')}。不要让他们出场、说话，也不要让在场角色转述他们的话或编造与他们的互动；要让他们出现，须写明对方此刻主动到场。`
      : '',
    idea ? `【导演的想法】\n${idea}` : '',
    args.statusLines ? `【角色此刻的状态（仅在场角色）】\n${args.statusLines}` : '',
    previous.length
      ? `【上一批选项（已经给过导演，这次换不同的方向）】\n${previous
          .map((option, index) => `${index + 1}. ${option}`)
          .join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(OPTIONS_PROMPT, args.agentMd) },
    { role: 'user', content: user },
  ]

  // 模型偶尔漏 JSON、或先写一段解释：换一次再试，比让导演直接看到失败强。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 第二次把纠正话放在末尾，比原样重发更容易让模型照格式输出。
    const attemptMessages =
      attempt === 0
        ? messages
        : [
            ...messages,
            {
              role: 'user' as const,
              content:
                '上一遍没有给出能解析的选项。这次只输出 JSON，不要解释、不要代码块：{"options":["第一条","第二条","第三条","第四条"]}',
            },
          ]
    let text = ''
    try {
      text = await runOptionsModel(args, attemptMessages)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[options] 生成选项失败（第 ${attempt + 1} 次）：${message}`)
      continue
    }
    if (looksLikeRefusal(text)) {
      console.warn(`[options] 模型拒绝了这次内容（第 ${attempt + 1} 次）：${text.slice(0, 200)}`)
      return { options: [], refusal: text.trim().slice(0, 400) }
    }
    const options = parseOptions(text)
    if (options.length) return { options, refusal: null }
    console.warn(
      `[options] 没解析出选项（第 ${attempt + 1} 次），原始输出：${text.slice(0, 400) || '（空）'}`,
    )
  }
  return { options: [], refusal: null }
}

async function runOptionsModel(args: NextOptionsArgs, messages: ChatMessage[]): Promise<string> {
  let text = ''
  for await (const chunk of getLlmRunner()({
    model: args.model,
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    messages,
  })) {
    if (chunk.type === 'delta' && chunk.text) text += chunk.text
    if (chunk.type === 'done') break
  }
  return text
}

// —— 让 AI 为某个角色设计状态项（只给名称与说明，不给具体值）——

const SUGGEST_PROMPT = `你是角色状态设计助手。根据导演的描述和这张角色卡，为这个角色设计「状态项」——这一场戏里值得持续跟踪的处境维度（例如好感度、伤势、怀疑程度、毒性积累）。

要求：
- 只给条目名称与一句说明（这一项看的是什么），不要给具体数值，不要写这个角色现在是多少。
- 名称 2~6 个字；说明一句话。
- 不超过 8 条，挑真正会随剧情变化、又需要被记住的；琐碎的一次性信息不要。
- 只输出 JSON：{"items":[{"name":"好感度","note":"对沈砚的信任与亲近程度"}]}`

export interface SuggestItemsArgs {
  /** 导演那句话，例如「他是毒医，身上带着慢性毒」。 */
  prompt: string
  /** 可选的角色卡上下文；不绑卡时生成的是通用模板。 */
  name?: string
  description?: string
  personality?: string
  model: string
  baseUrl?: string
  apiKey?: string
}

/** 从模型输出里读出状态项清单；格式不对就当没生成。 */
export function parseSuggestedItems(text: string): StatusItem[] {
  const json = sliceJson(text)
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as { items?: unknown }
    if (!Array.isArray(parsed.items)) return []
    const out: StatusItem[] = []
    for (const entry of entriesOf(parsed.items)) {
      const name = String(entry.name ?? '').trim().slice(0, 12)
      const note = String(entry.note ?? '').trim().slice(0, 60)
      if (!name || out.some((item) => item.name === name) || out.length >= MAX_STATUS_ITEMS) continue
      out.push({ name, note })
    }
    return out
  } catch {
    return []
  }
}

/** 为某个角色（或通用场景）生成一组状态项；失败返回空数组，由界面提示再试。 */
export async function suggestStatusItems(args: SuggestItemsArgs): Promise<StatusItem[]> {
  const brief = [
    args.name?.trim() ? `角色名：${args.name.trim()}` : '',
    args.description?.trim() ? `人物设定：${args.description.trim().slice(0, 800)}` : '',
    args.personality?.trim() ? `性格：${args.personality.trim().slice(0, 400)}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  const user = [brief, `导演的描述：${args.prompt}`].filter(Boolean).join('\n\n')
  const messages: ChatMessage[] = [
    { role: 'system', content: SUGGEST_PROMPT },
    { role: 'user', content: user },
  ]
  let text = ''
  try {
    for await (const chunk of getLlmRunner()({
      model: args.model,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      messages,
    })) {
      if (chunk.type === 'delta' && chunk.text) text += chunk.text
      if (chunk.type === 'done') break
    }
  } catch {
    return []
  }
  return parseSuggestedItems(text)
}
