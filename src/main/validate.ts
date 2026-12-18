import { checkManagedOutput } from './managed/project'
import { BACKEND_ENTRY, BACKEND_MAX_BYTES, BACKEND_SOURCE, isBackendSpec } from '../shared/backend'
import fs from 'node:fs'
import path from 'node:path'
import { KNOWN_PERMISSIONS } from '../shared/types'
import { analyzeProject, type ProjectAnalysis } from './projectIndex'

export interface ValidationIssue {
  file: string
  message: string
}

const MAX_FILE_BYTES = 500 * 1024
const MAX_TOTAL_BYTES = 5 * 1024 * 1024   // vendor 库可能较大
const FORBIDDEN_JS = [
  { re: /\brequire\s*\(/, msg: '禁止使用 require()——前端没有 Node 环境' },
  { re: /\bprocess\s*\./, msg: '禁止访问 process——前端没有 Node 环境' },
  { re: /['"`]node:/, msg: '禁止引用 node: 模块' },
  { re: /\blocalStorage\b/, msg: '禁止使用 localStorage（迁移会丢数据），用 egg.storage' }
]
export function validateEgg(dir: string, project: ProjectAnalysis = analyzeProject(dir)): ValidationIssue[] {
  const issues: ValidationIssue[] = [...project.issues]
  const files = new Set(project.files)
  const add = (file: string, message: string) => issues.push({ file, message })

  // manifest
  let manifest: Record<string, unknown> | null = null
  let isWidget = false
  try {
    if (!files.has('manifest.json')) throw new Error('manifest.json 缺失或不是安全项目文件')
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8'))
  } catch (e) {
    add('manifest.json', `无法解析: ${(e as Error).message}`)
  }
  if (manifest) {
    if (typeof manifest.eggId !== 'string' || !manifest.eggId || manifest.eggId === '__PLACEHOLDER__') {
      add('manifest.json', 'eggId 缺失')
    } else if (manifest.eggId !== (manifest.eggId as string).toLowerCase()) {
      add('manifest.json', 'eggId 必须全小写')
    }
    if (typeof manifest.name !== 'string' || !(manifest.name as string).trim() || manifest.name === '未命名扭蛋') {
      add('manifest.json', 'name 必须填写一个有意义的应用名')
    }
    if (manifest.hostApiVersion !== '1') add('manifest.json', 'hostApiVersion 必须是 "1"')
    if (!Array.isArray(manifest.permissions)) {
      add('manifest.json', 'permissions 必须是数组')
    } else {
      for (const p of manifest.permissions as unknown[]) {
        if (!KNOWN_PERMISSIONS.includes(p as never)) add('manifest.json', `未知权限 "${p}"`)
      }
    }
    if (manifest.backend !== undefined && !isBackendSpec(manifest.backend)) {
      add('manifest.json', 'backend 必须是 {"entry":"backend.cjs"}')
    }
    if (files.has(BACKEND_ENTRY) !== isBackendSpec(manifest.backend)) {
      add('manifest.json', 'backend 声明和 backend.cjs 入口必须同时存在')
    }
    // window 字段（可选）：类型/尺寸/布尔校验，尺寸越界由运行时钳制不报错
    if (manifest.window !== undefined) {
      const w = manifest.window
      if (typeof w !== 'object' || w === null || Array.isArray(w)) {
        add('manifest.json', 'window 必须是对象')
      } else {
        const win = w as Record<string, unknown>
        if (win.type !== undefined && win.type !== 'standard' && win.type !== 'widget') {
          add('manifest.json', 'window.type 只能是 "standard" 或 "widget"')
        }
        isWidget = win.type === 'widget'
        for (const k of ['width', 'height'] as const) {
          if (win[k] !== undefined && (typeof win[k] !== 'number' || !Number.isFinite(win[k] as number))) {
            add('manifest.json', `window.${k} 必须是数字`)
          }
        }
        if (isWidget) {
          for (const k of ['width', 'height'] as const) {
            if (typeof win[k] !== 'number') add('manifest.json', `widget 必须明确声明 window.${k}`)
            else if ((win[k] as number) < 96 || (win[k] as number) > 1600) {
              add('manifest.json', `widget 的 window.${k} 必须在 96~1600 之间`)
            }
          }
        }
        for (const k of ['alwaysOnTop', 'autoStart'] as const) {
          if (win[k] !== undefined && typeof win[k] !== 'boolean') {
            add('manifest.json', `window.${k} 必须是布尔值`)
          }
        }
      }
    }
  }

  if (!files.has('index.html')) add('index.html', '入口文件缺失')

  try { checkManagedOutput(dir) }
  catch (error) { add(BACKEND_SOURCE, (error as Error).message) }

  // Reuse the safe index: never follow symlinks or inspect data/checkpoints.
  let total = 0
  const scan = () => {
    for (const relPath of project.files) {
      if (relPath.startsWith('vendor/')) continue
      const abs = path.join(dir, relPath)
      const size = fs.statSync(abs).size
      total += size
      if (relPath.startsWith(BACKEND_SOURCE + '/')) continue
      if (relPath === BACKEND_ENTRY) {
        if (size > BACKEND_MAX_BYTES) add(relPath, 'Node 后台不能超过 2 MiB')
        continue
      }
      if (size > MAX_FILE_BYTES) add(relPath, `单文件超过 ${MAX_FILE_BYTES / 1024}KB`)

      const ext = path.extname(relPath).toLowerCase()
      if (!['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.svg', '.txt'].includes(ext)) continue
      const content = fs.readFileSync(abs, 'utf-8')

      // URL strings can be user content or backend arguments. Actual frontend
      // resource edges are checked by the index, CSP and the renderer session.
      if (['.js', '.mjs', '.cjs'].includes(ext)) {
        for (const rule of FORBIDDEN_JS) {
          if (rule.re.test(content)) add(relPath, rule.msg)
        }
        // Syntax and actual module imports/exports are checked by analyzeProject using Acorn.
      }
      if (ext === '.html' && /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(content)) {
        add(relPath, 'CSP 禁止内联 <script>，JS 必须放外部文件')
      }
    }
  }
  try {
    scan()
  } catch (e) {
    add('.', `扫描失败: ${(e as Error).message}`)
  }
  if (total > MAX_TOTAL_BYTES) add('.', `蛋总体积超过 ${MAX_TOTAL_BYTES / 1024 / 1024}MB`)

  return issues
}
