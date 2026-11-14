import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_AGENT } from './session-fs'

/**
 * 全场通用指令，每回合现读，改文件后下一回合立即生效，不用重启。
 *
 * 两层叠加：
 * - 工作区根目录的指令按模型二选一——选了 `gemini-4-argon` 就读 `gemini-4-argon.md`，
 *   没有这个文件才退回 `AGENTS.md`（或单数 `AGENT.md`），是整本书的默认规则。
 * - 会话目录的 `<model>.md` / `AGENT.md` 只对这一场戏生效、排在工作区之后，
 *   冲突时更具体的那层更靠后、更容易被模型当成补充。
 *
 * 会话里的 `AGENT.md` 是新建会话时写入的模板说明，没被导演改过时不算指令，避免白占 prompt。
 */
export function resolveAgentMd(dir: string, model: string, workspace: string): string {
  const layers = [readWorkspaceRules(workspace, model), readSessionRules(dir, model)].filter(Boolean)
  return layers.join('\n\n')
}

/** 模型名 → 指令文件名（不含 `.md`）：路径分隔符与 Windows 非法字符换成 `-`。 */
export function modelFileName(model: string): string {
  return model
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/[.\s]+$/g, '')
}

/**
 * 工作区级默认指令：该模型的 `<model>.md` 优先；没有（或内容为空）才用 `AGENTS.md`，
 * 其次单数 `AGENT.md`。模型专属文件是「这个模型专属的规则」，不再与默认规则叠加。
 */
function readWorkspaceRules(workspace: string, model: string): string {
  const modelText = readWorkspaceModelRules(workspace, model)
  if (modelText) return modelText
  for (const name of ['AGENTS.md', 'AGENT.md']) {
    const text = readText(path.join(workspace, name))
    if (text) return text
  }
  return ''
}

/** 工作区根目录与该模型同名的指令文件；文件名比较忽略大小写，方便跨平台。 */
function readWorkspaceModelRules(workspace: string, model: string): string {
  const file = findWorkspaceModelFile(workspace, model)
  return file ? readText(file) : ''
}

function findWorkspaceModelFile(workspace: string, model: string): string | null {
  const stem = modelFileName(model)
  if (!stem) return null
  const file = path.join(workspace, `${stem}.md`)
  if (existsSync(file)) return file
  // 大多数平台直接命中；找不到时再按忽略大小写的文件名扫一遍目录。
  const wanted = `${stem}.md`.toLowerCase()
  try {
    for (const entry of readdirSync(workspace)) {
      if (entry.toLowerCase() === wanted) return path.join(workspace, entry)
    }
  } catch {
    // 工作区不可读时按「没有模型专属指令」处理，回退 AGENTS.md。
  }
  return null
}

/** 本场指令：`<model>.md` 优先，其次 `AGENT.md`；模板原文不算。 */
function readSessionRules(dir: string, model: string): string {
  const stem = modelFileName(model)
  const modelFile = stem ? path.join(dir, `${stem}.md`) : ''
  if (modelFile && existsSync(modelFile)) {
    const text = readText(modelFile)
    if (text) return text
  }
  const text = readText(path.join(dir, 'AGENT.md'))
  // 新建会话时写入的占位说明不是导演写的指令。
  if (!text || text === DEFAULT_AGENT.trim()) return ''
  return text
}

function readText(file: string): string {
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8').trim()
}
