# dsh-balance-readout

DeepSeek Harness（DSH）插件：在输入框下方显示当前账户余额和**本对话消耗**，每个读数都可以点开看明细。

- 选用 DeepSeek 模型时，显示**余额**（真实值）与**本对话**消耗（估算值）。
- 选用 WorkBuddy 模型时，改为显示 **WorkBuddy 积分**（真实余额）与 **本对话消耗的积分**。
- 同一会话里派出的子智能体，以及主会话与子智能体各自使用的模型，都按各自那一笔计入消耗。

## 安装

尚未发布到 npm。把本仓库克隆到本地后，通过 DSH 的插件管理以本地目录方式安装。

装完重启 DSH 使 host 半生效；之后只改样式或价格表时刷新页面即可。

精确计价靠 host 半的一条只读路由（读取本机会话日志）；未重启或路由不可用时，界面自动退回「累计 token × 单价」估算，胶囊上会带 `≈`。

## 和 WorkBuddy 插件的关系

WorkBuddy 模型下的两枚读数来自独立插件 **[dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)**（npm: `dsh-connect-workbuddy`）注册的只读路由：

- `GET /plugins/dsh-connect-workbuddy/usage?region=cn|global`：积分余额与当前模型倍率
- `GET /plugins/dsh-connect-workbuddy/consumption`：本会话逐笔扣减的消耗账本

本插件**不依赖、也不打包**对方代码，只用 HTTP 读取；没装或未登录只影响那两枚，DeepSeek 的两枚照常工作。上游给的实测消耗优先，读不到才按「token × 模型倍率 ÷ 120000」估算（带 `≈`）。换算基准依据见 [docs/WORKBUDDY-CREDIT-BASIS.md](docs/WORKBUDDY-CREDIT-BASIS.md)。

## 计价说明

金额按官网单价（元 / 百万 tokens）估算，随高峰、空闲时段自动切换：高峰为北京时间工作日 9:00–12:00、14:00–18:00，空闲价为高峰价一半。会话日志里每一笔按其发生时的时段和模型计价，**不是**用当前时段乘累计量。

已知偏差：法定节假日当天按高峰价计（偏高）；缓存写入并入未命中价（偏高）；网页 Search / Fetch 按次计费未计入。`PRICING_MODEL` 是显式常量（默认 `deepseek-flash`），在输入框里切换 DeepSeek 模型后需手动改它（`'deepseek-flash'` 或 `'deepseek-v4-pro'`）。

## 自检

```sh
npm test   # 自检 + 渲染冒烟 + 日历一致性（共三套）
```

`tools/verify.mjs`：manifest、patch、inject、路由、主题令牌、定价表；`tools/render-smoke.mjs`：用 React、DOM、定时器替身实际渲染十余种形态（含失败降级）；`tools/check-tables.mjs`：两半的 2026 节假日表一致。

## 许可

MIT
