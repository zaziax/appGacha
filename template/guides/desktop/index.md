# 标准桌面窗口

可以省略 `manifest.window`，或设置 `type` 为 `standard` 并选择适合任务的宽高和置顶状态。宿主在窗口顶部显示页面标题和窗口控件。布局、样式和交互由作者决定。

## 标题栏与可用空间

宿主固定标题栏高度为 38px，并为 body 添加相应的顶部内边距。普通文档流会自动避开标题栏。固定定位、部分绝对定位和视口单位仍可能覆盖它。

- 全屏画布容器可以用 `position: fixed; inset: var(--titlebar-h, 38px) 0 0 0`，画布按容器的 `clientWidth` 和 `clientHeight` 调整。
- 浮动控件可以用 `top: calc(var(--titlebar-h, 38px) + 12px)`。使用独立于页面的选择器，避免影响宿主的窗口按钮。
- 页面使用视口高度时考虑默认外边距和盒模型。通过验收结果的 `initialLayout` 查看首屏情况。

## 文件与入口

入口 index.html 初始没有挂载脚本或样式。可用 `<script type="module" src="./src/main.js"></script>` 加载自己的入口。根目录的 app.js 和 style.css 是兼容已有工具的空文件。支持浏览器原生 API、Canvas、SVG、WebGL、预置库或随包提供的前端构建产物。

文件工具以应用根目录为基准，模块导入以当前 JS 文件为基准。

- 根目录的 app.js 可用 `import … from './src/store.js'`。
- src/tasks.js 可用 `import … from './store.js'`。
- src/stats.js 可用 `import … from '../vendor/chart.esm.js'`。

## 收藏柜图标

制作根目录 icon.svg。图形应能在小尺寸下辨认，避免外部链接或脚本。操作图标可自行绘制，也可查 libraries 指南。
