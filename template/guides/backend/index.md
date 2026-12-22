# Node.js 后台开发指南

需要外部 API、处理任意本地文件或启动本机程序时，先告诉用户具体用途、会访问哪些数据以及需要完整本机权限。普通交互、播放声音、显示图表、持久化、模型调用优先使用浏览器和现有宿主能力。不要为方便而默认加后台。

## 清单和调用

在 manifest.json 顶层增加 `"backend": {"entry":"backend.cjs"}`。保留常规 permissions 列表，里面不加 Node 权限。在扭蛋根目录创建同名文件。不要用 script 标签、前端 import 或 fetch 加载此入口。

```js
// backend.cjs
const fs = require('node:fs/promises')
const path = require('node:path')

exports.saveNote = async ({ text }, { dataDir }) => {
  if (typeof text !== 'string' || text.length > 10000) throw new Error('Invalid note')
  await fs.writeFile(path.join(dataDir, 'note.txt'), text, 'utf8')
  return { length: text.length }
}
```

```js
// app.js
saveButton.addEventListener('click', async () => {
  saveButton.disabled = true
  try {
    const text = editor.value
    const result = await egg.backend.call('saveNote', { text }, { length: text.length })
    status.textContent = '已保存 ' + result.length + ' 个字符'
  } catch (error) {
    status.textContent = '未能保存。' + error.message
  } finally {
    saveButton.disabled = false
  }
})
```

- 每个方法接收一个 JSON 参数和由宿主提供的只读上下文。上下文含 eggId、appDir、dataDir。dataDir 是 data/backend，自动建立，整蛋迁移保留，纯应用分享排除。稳定文件名由后台确定，避免拼接用户提供的路径。
- 前端调用第三个参数是验收用的 JSON 返回值。预览、自动交互和入柜复验只用模拟值，省略会拒绝调用。实际运行拒绝授权、执行出错或超时都会抛错，绝不把模拟数据冒充真实结果。给出可读状态，不要自动重试或反复弹窗。用户拒绝后本会话内重试不会弹窗。应提示用户关闭该扭蛋所有窗口和扭蛋空间视图，再重新打开并触发后台操作。
- 方法名用字母开头的英文标识符，最长 64 字符。单次请求与响应各最多 1 MiB JSON，每个后台最多 32 个并发调用。超过 30 秒宿主终止后台并取消所有待处理调用。大文件在后台用流处理，只返回摘要或相对路径。对外部请求设置更短的超时，限制响应大小，验证来源，禁止把密钥放进代码或日志。
- 前端始终处于沙箱中。后台首次调用触发宿主授权，可读写本机文件、联网、启动进程。每个应用共享一个独立进程。关闭最后一个视图或进程退出后，再次使用需重新授权。不要暴露通用 shell、任意代码求值或无限制的文件代理接口。

## 多文件和 npm 依赖

需要多文件或第三方 JS 包时，在清单中声明同样的 backend 字段。将后台源码写入 `backend-src/index.ts` 或 `backend-src/index.js`，二选一。可以用 ES Module 的具名导出和相对路径导入辅助文件。不要同时手写或覆盖生成的 backend.cjs 和 backend-src/appgacha.lock.json。

在 backend-src/package.json 只写 dependencies，直接依赖使用精确版本。无依赖时可以省略此文件。

```json
{ "dependencies": { "js-yaml": "5.3.0" } }
```

在 backend-src/index.ts 中实现方法。例如解析用户提供的 YAML 文档。

```ts
import { load } from 'js-yaml'

export function parseNote(text: string) {
  if (typeof text !== 'string' || text.length > 100000) throw new Error('Invalid input')
  return load(text)
}
```

- 内置 check_egg 或外部 check_draft 会先构建。未命中缓存时会向 registry.npmjs.org 请求公开包的元数据与归档，核对 SHA-512。包名将发送到 npm。不要使用私有包名、密钥或公司内部地址。
- 宿主只解析普通 dependencies 声明和传递依赖的 semver 范围。支持可打包的 JS、TS 和 JSON。TS 只转译。避免安装脚本、原生扩展、Git、URL、本机路径、需要 peer/optional 依赖的包、动态 require 或运行时读取包内资源。保留必要的第三方许可证。
- 工程最多 128 个条目、2 MiB 源码，每个源文件最多 500 KiB。最多 48 个 npm 包，单包下载 5 MiB、解压 16 MiB，整体解压 48 MiB。生成的 backend.cjs 最多 2 MiB。依赖构建限时 90 秒。
- 修改现有应用时优先编辑 backend-src/ 中的原始文件。只分享应用时不含这个目录。完整迁移和云端同步会保留它。运行时只加载 backend.cjs。没有源码目录的旧扭蛋继续支持自包含的 CommonJS。
