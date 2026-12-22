# AppGacha 桌面运行契约

从用户目标出发选择标准桌面应用或悬浮组件。交互、构图、视觉语言和模块组织由作者决定。宿主不要求使用特定页面布局、CSS 类或入口模块。

外部 Agent 可以在本地独立开发，最后用 appgacha submit 或 submit_project 提交成品目录。只需提供运行所需文件，宿主分配应用标识。详见 submission。

## 运行边界

- 填写 manifest.json 的 name、permissions 和需要的 window、backend。保留宿主写入的 eggId、hostApiVersion、wish、createdBy。设置 index.html 的 title，为收藏柜提供 icon.svg。入口初始为空，脚本与样式需要显式引用。
- standard 是默认窗口，固定定位的内容避开 38px 宿主标题栏。widget 是透明无框悬浮组件，需在 window 内声明 width、height 各 96–1600，所有状态边缘透明、控件可达、主体完整。
- 沙箱前端仅使用本地 HTML、CSS、JS 与资源。禁止内联脚本、外部加载、前端 Node、localStorage。持久化用 egg.storage、egg.db、egg.fs 或后台 context.dataDir。
- 常规权限按需声明 ai、db、storage、fs、zip、notify、schedule、window、network。AI 使用 egg.ai。network 对应局域网 egg.net。egg.ui 免声明。
- 需要 npm 包、互联网或系统文件时可声明独立 Node 后台，使用 egg.backend.call。后台具有本机账户完整权限，首次使用由用户另行授权。说明数据访问与用途，不在源码中保存密钥。隔离验收不会执行真实后台。
- 只修改工作区源码，保留用户数据。文件工具使用项目根目录相对路径，模块导入相对当前文件。前端源码单文件上限 500 KiB，后台产物 2 MiB，项目检查上限 5 MiB（预置 vendor 除外）。
- 尊重用户语言和明确的视觉偏好，操作用文字或 SVG，保持可读和可操作。测试核心行为，区分已验证结果和仍需真实环境确认的功能。

## 按需查阅

内置工具 read_guide 与外部 get_guide、CLI guide 使用相同主题。外部工具也接受 guides/backend 等原有路径。

| 主题 | 内容 |
| --- | --- |
| submission | 独立开发后的目录交付、预览和再提交 |
| dev | 监听目录变化、交互式开发预览、日志、窗口截图与临时场景 |
| maintenance | 外部智能体取得授权、取出已安装应用的代码、预览和原位更新 |
| api | egg.* 完整类型和权限 |
| icons | 预置图标名称清单，内置工具可用 search_icon 按关键词检索 |
| desktop | 标准窗口、标题栏、入口与资源路径 |
| widget | 透明边界、交互与可选辅助库 |
| libraries | 图标、前端库与模块导入 |
| backend | 独立 Node、npm、打包、授权与预览 |
| net-lan | 局域网联机及其子章节 |
| verification | 场景定义、断言和验收范围 |
