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
- 前端调用第三个参数是验收用的 JSON 返回值。预览、自动交互和入柜复验只用模拟值，省略会拒绝调用。实际运行拒绝授权、执行出错或超时都会抛错，绝不把模拟数据冒充真实结果。给出可读状态，不要自动重试或反复弹窗。
- 方法名用字母开头的英文标识符，最长 64 字符。单次请求与响应各最多 1 MiB JSON，每个后台最多 32 个并发调用。超过 30 秒宿主终止后台并取消所有待处理调用。大文件在后台用流处理，只返回摘要或相对路径。对外部请求设置更短的超时，限制响应大小，验证来源，禁止把密钥放进代码或日志。
- 前端始终处于沙箱中。后台首次调用触发宿主授权，可读写本机文件、联网、启动进程。每个应用共享一个独立进程。关闭最后一个视图或进程退出后，再次使用需重新授权。不要暴露通用 shell、任意代码求值或无限制的文件代理接口。
- 支持 Node 内置模块和能在构建期合并的 JS 依赖。外部作者用 CLI 的 bundle 命令将已有项目中的 JS/TS 和已安装的依赖打成一个 CommonJS 文件。没有构建工具时只写自包含的 backend.cjs 和内置模块。运行时不会下载依赖。不要依赖原生扩展、动态查找模块、外部资源文件或安装脚本。不要把源码项目的 node_modules 放进扭蛋。发布前单独验证真实后台行为。
