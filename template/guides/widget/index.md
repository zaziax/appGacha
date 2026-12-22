# 悬浮组件

manifest.window.type 设为 widget，width 和 height 都是必填数字（96–1600 像素）。alwaysOnTop 按使用场景选择。宿主提供独立的悬停控制条。没有标题栏，无需预留 standard 的 38px。形状、比例、内容和实现均可自定。

## 透明边界和交互

可以自绘任意形状，使用自定义 DOM 或单个 Canvas。测试时检查这些表现。

- html、body 背景透明，边缘留白足以容纳阴影、动画和光晕。使用 WebGL 时检查背景 alpha 和相机视野。
- 信息在浅色、深色和复杂壁纸上都能看清。主体周围透明，文字有足够对比度。
- 内容留在窗口内，按钮、弹层和设置项在每个状态都能触达。较长的内容可以在内部区域滚动。

## 可选的 Widget Shell

需要内置换页和安全边距时可引用 `widget.css` 和 `widget.js`。自定义样式写在自己的文件中。

```html
<link rel="stylesheet" href="base.css">
<link rel="stylesheet" href="widget.css">
<link rel="stylesheet" href="style.css">
...
<body class="widget-body">
  <main class="widget-shell" data-widget-shell>
    <div class="widget-surface" data-widget-surface>
      <section class="widget-page" data-widget-page="main" data-active="true">
        <!-- 核心信息与直接操作 -->
        <button data-widget-go="settings" aria-label="设置">...</button>
      </section>
      <section class="widget-page" data-widget-page="settings">
        <header class="widget-page-header">
          <button class="widget-back" data-widget-back aria-label="返回">...</button>
          <span class="widget-page-title">设置</span>
        </header>
        <div class="widget-scroll"><!-- 设置项，可受控滚动 --></div>
      </section>
    </div>
  </main>
  <script type="module" src="widget.js"></script>
  <script type="module" src="app.js"></script>
</body>
```

- `widget-shell` 固定并裁切在透明 BrowserWindow 内。
- `widget-surface` 默认与窗口边缘相距 14px，调整 CSS 变量时保留足够的透明空间。
- `widget-page` 是固定画布内的页面，`data-widget-go` / `data-widget-back` 由 `widget.js` 管理换页，Esc 也会返回。
