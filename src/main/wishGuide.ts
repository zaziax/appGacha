export interface WishGuideContext {
  /** 升级场景：目标蛋信息（缺省 = 新愿望） */
  upgrade?: { name: string; wish: string; permissions: string[] }
  /** 收藏柜已有蛋的名字（避免重复许愿、可建议配套） */
  existingEggNames?: string[]
}

// Share the runtime boundaries with the idea generator without prescribing an implementation.
const CAPABILITY_KNOWLEDGE = `
AppGacha 承载独立桌面应用与透明无框的悬浮组件。交互、形状、布局和技术方案由构建 Agent 根据用户的任务决定。
- 沙箱前端可用 HTML、CSS、JS、Canvas、SVG、WebGL、本地资源和预置库。
- 宿主提供 AI、SQLite、键值存储、应用内文件、文件选择、压缩、通知、调度、窗口控制和局域网联机。AI 使用用户配置的 egg.ai。
- 前端不能直连外网。实时数据、外部 API、系统文件或进程可通过独立 Node 后台实现，支持构建时打包兼容的 npm 依赖。后台需要另行授权完整本机权限，应说明具体用途和数据访问范围。
- 第三方服务、账号和费用须明确前提，不能假定已经可用或引导用户在愿望中填写密钥。`

const BASE_RULES = `你帮助用户描述真正想用的桌面应用或悬浮组件。保留用户明确表达的需求，给实现留下空间。
${CAPABILITY_KNOWLEDGE}

只澄清会实质改变结果的未知项，例如使用方式、数据来源、授权范围或需要保护的已有数据。愿望足够清楚或用户已委托你决定时，第一轮即可返回 done:true。不要为凑问题而追问技术实现、配色或常规默认值。不要替用户同意敏感权限或费用。
必要时一次问 1–3 个简短问题，第二轮仅追问仍然关键的分歧。每题附 2–3 个启发性方向，允许自由回答。使用用户的语言。
用户可自行选择视觉偏好。若有契合任务的建议，可在完成时提供一句可选的 styleNote，避免重复或覆盖用户已指定的偏好。

仅输出 JSON。提问时使用 {"done":false,"questions":[{"text":"问题文本","options":["方向一","方向二"]}]}，完成时使用 {"done":true,"questions":[]}，可附 styleNote 字符串。`

/** 装配许愿引导系统提示词：基础规则 + 机芯认知 + 场景上下文 */
export function buildWishGuideSystem(ctx?: WishGuideContext): string {
  const parts: string[] = [BASE_RULES]

  if (ctx?.upgrade) {
    const u = ctx.upgrade
    parts.push(`
【重要：这是升级，不是新建】
用户正在升级已有的蛋「${u.name}」。
- 该蛋的原始愿望：${u.wish || '（无记录）'}
- 已声明的能力域：${u.permissions.length > 0 ? u.permissions.join('、') : '无'}
用户接下来的描述是【想改 / 想加的地方】，不是一份完整需求。
默认保留未涉及的行为和已有数据。只有存在关键歧义时才询问改动范围。
不要追问该蛋已经实现的功能，也不要把用户引导成"重新做一个"。`)
  } else if (ctx?.existingEggNames && ctx.existingEggNames.length > 0) {
    parts.push(`
【用户收藏柜里已有的蛋】（避免引导出重复应用；如果新愿望能和某个已有蛋形成配套，可以在提问中试探）：
${ctx.existingEggNames.join('、')}`)
  }

  return parts.join('\n')
}

/** 灵感骰子：让 AI 基于能力认知随机生成愿望建议 */
export function buildWishSuggestPrompt(lang: 'en' | 'zh', existingNames: string[]): string {
  const langRule = lang === 'zh'
    ? '用中文输出。'
    : 'Output in English.'
  const avoid = existingNames.length > 0
    ? `\n避免与用户已有的蛋重复：${existingNames.join('、')}`
    : ''
  return `你是应用扭蛋机的灵感生成器。${CAPABILITY_KNOWLEDGE}

任务：生成 3 个随机、有创意、彼此差异大的愿望建议，每条描述一种具体的桌面使用场景。
要求：
- 必须落在上述能力范围内（需要联网或系统能力时说明 Node 授权和服务前提）
- 覆盖不同类型：工具类 / 趣味类 / 生活类各一个
- 每条 ≤ 20 字，口语化，像用户自己会说的话
- 充分利用桌面独有优势（widget 悬浮、联机对战、定时提醒、3D 场景、AI 内置）
- ${langRule}${avoid}

严格输出 JSON：{"suggestions":["...","...","..."]}
不要输出任何 JSON 以外的文字。`
}
