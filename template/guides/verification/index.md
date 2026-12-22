# 验收工具

内置 check_egg 和外部 check_draft 支持 scenarios 数组。用能证明用户目标的行为断言，例如输入数值后验证结果。省略场景只检查启动或复用已经提交的场景。验收后台界面时只会使用 preview 模拟值，真实 Node、外部服务、系统弹窗、真实模型与联机仍需单独实测。

```json
{
  "scenarios": [{
    "name": "改变份量后总价更新",
    "steps": [
      {"action":"fill","selector":"#quantity","value":"3"},
      {"action":"click","selector":"#calculate"},
      {"action":"assert","selector":"#total","property":"text","equals":"30"}
    ]
  }]
}
```

initialLayout 提供场景执行前的首屏尺寸、标题栏高度、根页面溢出像素和控件计数。controlsOutsideViewport 统计部分或全部超出可用视口的控件。可滚动页面也可能有此类控件，该信息只供设计判断。

每个 selector 使用唯一命中的 CSS 选择器。每个场景 1–30 步，至少包含一个 assert 或 assert-change。最多 5 个场景。

- click 点击可见且可操作的控件。
- fill 的 value 是字符串，用于可编辑的普通输入框。
- wait 的 ms 为 0–5000 的整数，全部场景等待合计不超过 15000 ms。
- assert 指定 property 为 text 或 value，使用 equals 或 contains 字符串之一。
- assert-change 指定 property 为 text 或 value，比较同一目标相对场景起点的变化。

失败时检查当前代码和实际观察值。保留回归覆盖。内置 check_egg 更改已提交场景时提供 scenario_change_reason。内置 finish 发起验收，外部安装用 request_install。

## Pi 自主实验

Pi 可以使用 probe_egg 在独立、静音的测试窗口做实验。setup 是可选的页面启动前脚本，script 是页面加载后的异步函数体，可以点击、等待、检查画布像素或采样 Web Audio。两段合计不超过 24,000 字符，返回不超过 12,000 字符的可序列化 JSON。整个窗口限时 45 秒。真实 Node、网络和用户数据不可用，AI 使用模拟结果。

    {"setup":"window.framesSeen = 0; requestAnimationFrame(function tick(){window.framesSeen++;requestAnimationFrame(tick)})","script":"const before = window.framesSeen; await new Promise(r => setTimeout(r, 250)); return {frames: window.framesSeen - before}"}

实验结果仅用于调试。试验用的脚本不会装进应用。正式检查会使用干净副本并保留原有回归场景。
