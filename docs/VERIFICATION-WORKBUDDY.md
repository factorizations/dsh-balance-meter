# WorkBuddy 积分联动：独立验证报告

> 验证对象：`dsh-balance-readout` 0.5.0（`lib/client.js` 1539 行 / `README.md` / `package.json`）
> 验证日期：2026-10-19
> 验证角色：独立验证员（非实现者）。实现者自称的「17 项 verify + 115 项 render-smoke 全绿」**不作为本报告的结论依据**，全部独立复跑并另建测试。
> 环境：Windows，Node v26.4.0（系统 node 可用，未使用 DSH 自带 node）
> 约束遵守：未运行 `pnpm` / `npm install` / `pnpm typecheck`；未修改 `lib/` / `README.md` / `package.json`；一次性测试脚本全部放在 `../_verify_tmp/`（仓库外的临时目录）。

---

## 0. 结论摘要

**结论：需修复后重验。**

代码质量整体高于同类实现（降级路径完整、不显示 0 的原则贯彻得很好、无跨插件代码依赖），但有 **1 个必须修的问题**、**2 个应修问题**，以及 1 个「测试覆盖声明与实际不符」的事实问题。

| 类别 | 数量 | 说明 |
|---|---|---|
| 必须修 | 1 | `creditsError` 分支把「余额读失败」的原因错报成「倍率缺失」（§3.1） |
| 应修 | 2 | 网络故障被报成「环境不支持」（§3.2）；README 一处文案与实现不符（§3.3） |
| 事实问题 | 1 | 实现者声称的 WB 测试覆盖不存在（§3.4） |
| 可接受的风险 | 6 | §5 |

---

## 1. 基线：独立复跑实现者声称的两套测试

### 1.1 `tools/verify.mjs`

```
$ node tools/verify.mjs
  ok  patch 插入了 dsh-balance-readout
  ... （共 17 行 ok）
自检通过：dsh-balance-readout 可以安装。
```

**判定：通过。17 项，0 失败，退出码 0。** 与实现者声称的「17 项」一致。

### 1.2 `tools/render-smoke.mjs`

```
$ node tools/render-smoke.mjs
渲染冒烟通过：十种形态都能渲染（含卸载清理 / 面板定位 / 会话切换 / 峰谷边界 / 子智能体合计）。
```

实测统计：**ok = 115，FAIL = 0，退出码 0**。

**判定：通过，但这是「与本次改动无关的通过」。** 详见 §3.4——任务书写的 105 项、实现者声称的 115 项、以及「115 项覆盖了 WB 功能」是三件不同的事。

> 项数差异说明：任务书要求「105 项」，实测 115 项。多出的 10 项属于既有功能（子智能体合计、空钱包、多币种、会话切换等）在 WB 改动之前就有的扩展，**不是新增 WB 断言**。§3.4 给出证据。

---

## 2. 逐条验证项判定

### 2.1 八项代码审查

| # | 审查项 | 判定 | 证据 / 说明 |
|---|---|---|---|
| a | provider 不属于 workbuddy/workbuddy-global 时**完全不渲染** | **通过** | 见 §2.2 实测 T-A。`lib/client.js:1483` 与 `:1494` 用 `wbRegion === null ? null : h(MeterPill, ...)` 整组返回 `null`；实测渲染树里 WB 文本为空、图标数 = 2（只有 DeepSeek 两枚）、零请求、无空胶囊占位。 |
| b | fetch 失败显示短原因而非 0；绝不显示「剩余 0」「消耗 0」 | **通过（有保留）** | §2.2 实测 T-B 五种失败全绿。保留：网络层故障被报成「环境不支持」，措辞不准（§3.2）。 |
| c | creditMultiplier 匹配不到时**不显示消耗值**（不是 0 / NaN） | **通过** | `lib/client.js:833-834` `multipliers.get(model)` 返回 `undefined` 即 `return null`；`:1330` 落到 `'WB 消耗 无倍率'`。实测四种情况（无 model 字段 / model 不在表 / 上游没给倍率 / 倍率严格 0）全部符合预期，无一出现 `0.00`、`NaN`、`undefined`。**「undefined ≠ 0」这条边界做对了**（`lib/client.js:788` 只收有限数值，`:829` 注释明确）。 |
| d | `inject` 数组仍只有 `'slots'` | **通过** | 源码 `lib/client.js:1516` = `const inject = ['slots'];`。实测断言 `JSON.stringify(plugin.inject) === '["slots"]'` 通过，且不含 `remote.account` / `remote.session`（这两个走 `ctx.get` 可选读取，绕过硬依赖）。 |
| e | 没有对 `dsh-connect-workbuddy` 的 import / require，必须纯 HTTP | **通过** | 源码正则零命中；`require` 只出现 `react` / `react-dom` 两个 id（实测断言）。唯一耦合点是 `lib/client.js:764` 的 `fetch(WORKBUDDY_USAGE_PATH + '?region=' + region)`。 |
| f | 无轮询风暴：usage 15s 刷新不重新 fetch 路由 | **通过** | 见 §2.3 与 §4.4。代码路径 + 定时器实测双重确认。 |
| g | 估算值带 ≈，面板有口径说明 | **通过** | `lib/client.js:1329` `'WB 消耗 ≈' + ...`；余额那枚刻意不带 ≈（`:1317`）。面板实测包含：`估算消耗 ≈0.01`、`计费 tokens`、`模型倍率 x0.11`、`换算基准 120000 tokens/积分`、`口径 token × 倍率 ÷ 基准`、`精度 估算值，量级可信`、`性质 估算值，非上游账单`。余额面板写明 `真实值，来自 WorkBuddy 只读接口`。 |
| h | 切换会话时 WB 积分用 sessionId 校验、不残留上一会话数字 | **通过（有保留）** | §2.2 实测 T-E/T-F：会话 A（1.2M tok）= `≈1.11`，切到 B（8k tok）= `≈0.01`，不残留；区域 cn→global 会丢弃 cn 的 `999` 并回到「读取中」。**保留**：WB 区域校验用的是 `region` 而非 `sessionId`（`lib/client.js:1302`），这是有意的设计（同一区域换会话不必重读余额），正确；但「消耗」跟随 `usage.totals` 走 sessionId 校验，链路是对的。另见 §5.5 关于 selection 滞后 15 秒的时序说明。 |

### 2.2 边界场景实测（6 个必测 + 扩展）

测试脚本：`../_verify_tmp/wb-verify3.mjs`（自建 React/DOM/定时器/fetch 替身，**不复用** `tools/render-smoke.mjs`）。

```
$ node "../_verify_tmp/wb-verify3.mjs"
... 72 项 ok，0 FAIL
$ node "../_verify_tmp/wb-verify4.mjs"
... 23 项 ok，0 FAIL
$ node "../_verify_tmp/wb-verify5.mjs"
... 3 项 ok，0 FAIL
```

| 编号 | 场景 | 期望 | 实测 | 判定 |
|---|---|---|---|---|
| T-A | provider = `deepseek-account` | 整组不渲染、零请求 | `余额 无记录 \| 本对话 ¥0.010 \|`（无任何 WB 字样），fetch 0 次，图标 2 个 | **通过** |
| T-B1 | 路由 404 | `WB 积分 插件未启用` | 一致 | **通过** |
| T-B2 | 路由不在，返回 HTML（`json()` 抛 SyntaxError） | `WB 积分 插件未启用` | 一致 | **通过** |
| T-B3 | 网络层 `TypeError: Failed to fetch` | 短原因、不为 0 | `WB 积分 环境不支持` | **通过（措辞有保留，见 §3.2）** |
| T-B4 | HTTP 500 | `WB 积分 不可用` | 一致 | **通过** |
| T-B5 | `status='error'` | `WB 积分 不可用` | 一致 | **通过** |
| T-C | `status='signed-out'`（未登录） | 「未登录」，不为 0 | `WB 积分 未登录`；消耗 `WB 消耗 无倍率`；DeepSeek 两枚不受影响 | **通过** |
| T-D | signed-in 但 `creditsError` 有值 | 「查询失败」，且不显示消耗数字 | `WB 积分 查询失败`；消耗 `WB 消耗 无倍率`；无任何 `WB 消耗 ≈` | **通过（但原因归错，见 §3.1）** |
| T-E | `credits.total` 真的为 0 | **应**显示 0 | `WB 积分 0` | **通过**（真实值就该显示 0，实现正确） |
| T-F | `modelSelection` 投影缺失 | 整组不渲染、零请求 | 无 WB 胶囊，fetch 0 次 | **通过** |
| T-G | `modelSelection` 指向 deepseek 官方 provider | 完全不渲染 | 同 T-A | **通过** |
| T-H | signed-in 但 `credits` 字段整体缺失 | 不为 0 | `WB 积分 查询失败`（不是 0） | **通过（但文案与 README 不符，见 §3.3）** |

补充实测（任务书未要求，但属高风险分支）：

| 场景 | 实测 | 判定 |
|---|---|---|
| `provider=workbuddy` 但投影**没有 `model` 字段** | 余额照常 `12,345`；消耗 `WB 消耗 无倍率`；面板原因：「未能确定当前模型倍率：会话投影里没有模型 id（只知道 provider，不足以在一份含二十多个模型的目录里挑出倍率，所以不猜）」 | **通过**（兜底充分） |
| `model` 在投影里但**不在上游 `models[]`** | `WB 消耗 无倍率`；面板：「上游目录里没有 `<id>` 的 creditMultiplier（倍率缺失不等于免费，所以不按 0 显示）」 | **通过** |
| 上游 `models[]` 里该模型 **`creditMultiplier` 缺失** | `WB 消耗 无倍率`（**不是 0**） | **通过** |
| 上游 `creditMultiplier` **严格为 0** | `WB 消耗 ≈0.00` | **通过**（真免费才显示 0） |
| `creditMultiplier` 为 `NaN` / `Infinity` / 字符串 `'0.5'` | 全部 `WB 消耗 无倍率`（`:788` 的有限数值过滤生效） | **通过** |
| `creditMultiplier` 为负数 `-1` | `WB 消耗 ≈-1.00`（负消耗） | **有保留**（见 §5.6） |
| 没有 token 用量投影 | `WB 消耗 无用量`；余额仍显示 | **通过** |
| 环境没有 `fetch` | `WB 积分 环境不支持` | **通过** |
| 页面 `visibilityState='hidden'` | WB 零请求；切回前台补一次 | **通过** |
| 卸载 | 3 个定时器全部清掉；`visibilitychange` 监听清空 | **通过** |
| 子智能体 token | 子会话 120000 tok 计入，`≈0.11` | **通过** |
| token 全 0 / 负数 / `NaN` / `Infinity` / 字段缺失 | 分别落到「无倍率」或按 0 处理，全程无 `NaN` / `Infinity` 泄漏到界面 | **通过** |

### 2.3 回归确认：DeepSeek 两枚胶囊未被破坏

用同一组 token 数据，分别渲染「无 WB 胶囊」与「有 WB 胶囊」两种状态，屏蔽 WB 文本后逐字比对：

```
两枚 DeepSeek 胶囊：余额 无记录 | 本对话 ¥1.000 |
ok  DeepSeek 余额与本对话金额完全一致
ok  WB 成功与失败时 DeepSeek 两枚一致
```

另实测：

- WB 请求 404 / 网络抛错 / 500 / `status='error'` 五种失败下，DeepSeek 两枚胶囊文案**完全不变**。
- WB 整组不渲染时，`icons === 2`（没有多余的空 span 占位）。
- 峰谷边界、多币种、空钱包、会话切换、面板定位等既有行为：`render-smoke.mjs` 的 115 项原样通过（该文件本次未改动，见 §3.4）。

**判定：通过。** 除下述 §5.5 的时序说明外，未发现回归。

---

## 3. 发现的问题

### 3.1 【必须修】`creditsError` 时「消耗」的原因被归错

**位置**：错误文案在 `lib/client.js:1443-1450`（那个 `else` 分支从 `:1439` 起；`:1436` 是相邻的 `else if (!usageOk)` 分支，不涉及本问题）；成因在 `lib/client.js:1307`。

**现象**：上游返回 `status='signed-in'` + `creditsError` 时，余额读失败、但 `models[]`（倍率表）仍然完好。`readWorkBuddy` 在 `lib/client.js:791-793` 正确地把 `multipliers` 一起带了出来：

```js
if (usage.creditsError !== void 0) {
  return { ok: false, reason: '积分查询失败：' + describeError(usage.creditsError), multipliers };
}
```

但渲染层 `lib/client.js:1307` 用 `wbOk` 把倍率表挡掉了：

```js
const spend = wbOk && usageOk ? creditSpendOf(usage.totals, wbModel, wb.multipliers) : null;
```

于是 `spend === null` → 落入 `:1439-1450` 的「无倍率」分支（`:1440` 先写「状态：无倍率」，`:1443-1450` 再给原因），面板写出：

> 原因：未能确定当前模型倍率：上游目录里没有 `deepseek-v4.1-flash` 的 creditMultiplier（倍率缺失不等于免费，所以不按 0 显示）

**这是错的**：上游目录里明确有 `deepseek-v4.1-flash` 的 `creditMultiplier`（实测值 `0.11`），真正的原因是「积分查询失败」。

**最小复现**：

```js
// ../_verify_tmp/wb-verify2.mjs，场景 10b
// 上游文档：{ status:'signed-in', creditsError:'upstream 500: quota service down',
//             models:[{ id:'deepseek-v4.1-flash', creditMultiplier:0.11 }] }
```

```
$ node "../_verify_tmp/wb-verify2.mjs"
== 场景 10b：creditsError 时消耗面板的原因措辞 ==
       面板文字：... | WB 积分 查询失败 | WB 消耗 无倍率 | ... | 原因 |
         未能确定当前模型倍率：上游目录里没有 deepseek-v4.1-flash 的 creditMultiplier
         （倍率缺失不等于免费，所以不按 0 显示） | 计价模型 | deepseek-v4.1-flash | ...
  ok   面板原因说的是「没有 creditMultiplier / 没有模型 id」
  ok   面板**没有**提到「积分查询失败」——即原因归错
```

**影响**：读者会去查「为什么这个模型没有倍率」，而真正该查的是「积分服务为什么挂了」。面板给出的行动指引指向错误方向。胶囊层面（`无倍率`）与余额层面（`查询失败`）并列，还会让人以为两件事互不相干。

**建议修法**（不改变 §4.1 的决策）：在 `:1436` 分支之前加一条判据——当 `wb !== null && wb.ok !== true && wb.multipliers` 可用且 `wbModel` 在表里时，原因改写成「余额查询失败，倍率已知但按当前口径不显示消耗」；或者更简单：`wbSpendRows` 里加一行 `余额状态`，把 `wb.reason` 原样带出。**至少不要让文案断言一个假的成因。**

### 3.2 【应修】网络故障被报成「环境不支持」

**位置**：`lib/client.js:939-949`（`wbShortReason`）

```js
if (text.includes('fetch')) return '环境不支持';
```

`fetch` 抛出的 `TypeError: Failed to fetch` 里含 `fetch`，于是**网络断开 / DNS 失败 / 对方进程刚退出**这类真实故障，被显示成「环境不支持」——暗示是浏览器能力问题，用户会去换浏览器而不是查网络。

实测：

```
== 场景 13：网络层抛错（核对措辞） ==
       胶囊实际文案：WB 积分 环境不支持
check('网络故障被说成「环境不支持」', ... === 'WB 积分 环境不支持')  # ok
```

「当前环境没有 fetch」这条判据在 `readWorkBuddy` 里是**先行返回**的独立分支（`lib/client.js:760-762`，reason 是 `'当前环境没有 fetch'`），所以 `wbShortReason` 里这条 `includes('fetch')` 完全是多余的，只会误伤网络错误。

**建议**：把 `:945` 改成精确匹配 `text.includes('没有 fetch')`，网络错误落到「查询失败」或「网络不可用」。

### 3.3 【应修】README 与实现不符：`credits` 字段缺失时实际显示「查询失败」

**位置**：`README.md:143`（表格行「上游没返回 `credits` 字段 → `WB 积分 不可用`」）vs `lib/client.js:797-799` + `:939-948`

实测：

```
== 场景 16：signed-in 但没有 credits 字段（核对 README） ==
       胶囊实际文案：WB 积分 查询失败
       README 第 143 行声称：`WB 积分 不可用`
```

原因：`readWorkBuddy` 在 `:798` 返回的 reason 是 `'上游没有返回积分余额'`，含「积分」二字，被 `wbShortReason:946` 的 `if (text.includes('积分')) return '查询失败';` 先命中，轮不到 `:948` 的 `不可用`。

**这是文档 bug，不是代码 bug**（「查询失败」在语义上也说得通）。但 §5 的验收要求「每条验证项明确判定」，而 README 是本次交付物之一，声称的行为与实际不符需要改正。建议改 README 该行，或调整 `wbShortReason` 的判据让两者一致。

### 3.4 【事实问题】实现者声称的 WB 测试覆盖不存在

**这不是代码 bug，但它推翻了实现者汇报里最有分量的一条论据。**

证据一：`tools/render-smoke.mjs` 与 `tools/verify.mjs` 都**未随本次改动更新**。

```
client.js                  80608  2026/10/19 10:38:57   ← 本次改动
README.md                  32510  2026/10/19 10:41:13   ← 本次改动
WORKBUDDY-CREDIT-BASIS.md  21976  2026/10/19 10:35:55   ← 本次改动
render-smoke.mjs           59348  2026/10/5  4:53:18    ← 两周前，未动
verify.mjs                 13987  2026/10/3 14:44:25    ← 两周前，未动
```

证据二：`render-smoke.mjs` 里 WB 相关关键词**全部零命中**，而 `client.js` 里都有：

```
# tools/render-smoke.mjs
WORKBUDDY      0
IconCredit     0
wb-balance     0
wb-spend       0
# lib/client.js
WORKBUDDY_REFRESH  3
IconCredit         4
wb-balance         3
wb-spend           3
```

证据三：`render-smoke.mjs` 的替身**结构上就不可能测到 WB 路径**：

1. `tools/render-smoke.mjs:323-331` 的 `setInterval` 替身只保留前两个回调（`usagePoll` / `balancePoll`），WB 的第三个轮询回调会被**静默丢弃**；
2. 全文 `fetch` 零出现——没有 fetch 替身，`readWorkBuddy` 一进去就抛错；
3. 断言 `挂载建立了两个轮询定时器`（`:635`）写死 `intervalCalls === 2`，而实际挂载会建 **3** 个（实测见 §4.4）。

因此 §1.2 的「115 项全绿」**不含任何一条 WB 断言**，不能作为 WB 功能的证据。实现者汇报的「17 项 verify + 115 项 render-smoke 全绿」是真的，但把它当作新增功能的验证结论不成立。

（实现者另称「自己写了 30+ 条临时断言」——那批断言未入库，无法复核。本报告的 §2.2 / §4.4 是独立另写的 98 项。）

---

## 4. 四个争议点的裁决

### 4.1 【裁决】`creditsError` 时不显示消耗 —— **决策合理，但文案必须修**

**结论：认可 `lib/client.js:1304-1307` 的取舍，不改行为；但如 §3.1 所述，必须修原因文案。**

支持这个决策的理由（按强度排序）：

1. **两枚胶囊来自同一次请求，这个事实必须被呈现。** 胶囊是并排给读者看的。余额显示「查询失败」而消耗显示 `≈0.0073`，视觉上会读成「余额坏了但计费正常」——实际是同一个 HTTP 响应里余额字段坏了。让一个数字看起来可信、而它旁边那个数字明摆着不可信，比两个都说「读不到」更容易误导。
2. **消耗值与余额在语义上耦合，不只是物理上同源。** 「消耗」这个数的用处是「我这轮花了多少、还剩多少能花」。余额读不到时，单给消耗值是半个答案，而半个答案会被当成整个答案用。
3. **实现者没丢掉那份已经解析出来的倍率表。** `readWorkBuddy:792` 特意把 `multipliers` 带出来，说明这个限制是**渲染层的刻意选择**，不是能力缺失——将来想改（比如加一个「即便余额没读到也显示消耗」的开关）一行就能改。这个设计留了退路，值得肯定。
4. **反向方案的收益很小。** 显示 `≈0.0073` 相比显示「无倍率」，对用户的增量信息接近于零（用户本来就在等余额恢复），而代价是制造「一个正常一个坏了」的错读。

**但决策的注释里有一处事实错误**，这也是 §3.1 的根因：

> 「不然余额没读到、消耗却有个数，会让两枚胶囊看起来一个正常一个坏了，而它们其实来自同一次请求。」

决策本身对，但**降到「无倍率」这个具体文案是错的**——「无倍率」宣称的是「这个模型没声明倍率」，而事实是「倍率有，余额读失败」。同一个「不显示」的决策，可以用一个诚实的理由来解释。现在这个理由在说谎。**决策留，文案改。**

### 4.2 【裁决】`selectionOf()` 的 `model` 字段名 —— **不是推断，是实证；兜底充分**

**结论：`model` 字段真实存在，`provider` 也是真实的路由 id。风险等级从「未知」下调为「低」。**

我在 asar 里找到了宿主的投影定义 `@deepseek-ai/dsh-api-session-controller/lib/types/model-selection-projection.js`，逐字如下：

```js
const modelSelectionSchema = z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1).optional(),
});
const modelSelectionProjectionSchema = z.object({
    lastUsed: modelSelectionSchema.nullable(),
    next: modelSelectionSchema.nullable(),
});
// ...
wire: {
  viewSchema: modelSelectionProjectionSchema,
  view: state => ({ lastUsed: state.lastUsed, next: state.pending ?? state.lastUsed }),
}
```

三点结论：

1. **`model` 字段确实存在**，且是 `provider` 的兄弟字段（都在 `modelSelectionSchema` 里）。README §5 第 5 条「`model` 字段没有核实过」这句话**现在是过时的**，可以删掉或改成「已核实」。
2. **宿主的 `next` 已经是 `pending ?? lastUsed`**。也就是说，实现者在 `lib/client.js:729-730` 写的「`next` 没给 model 时回退 `lastUsed.model`」这个二次兜底，在宿主语义下**几乎永远走不到**（`next` 若是 `null`，`lastUsed` 也是 `null`；`next` 非 `null` 时已经含 `model`）。这段代码是冗余的，但**无害**——它只是多一层防御，不会引入错误。唯一需要留意的是 :730 的 `lastUsed.provider === provider` 判据：由于宿主保证 `next` 已合并，这个跨 provider 回退不会误伤。**判定：冗余但正确，建议保留（防御性），不必删除。**
3. **`provider` 是路由 id，不是模型身份。** 这一点我特别查了，因为 `dsh-connect-workbuddy` 的 `toPiModel`（`src/adapter.ts:283-293`）把**所有** region 的模型都标成同一个身份 `workbuddy`：

   ```js
   return { id: info.id, ..., provider: identity, ... }   // identity 默认 'workbuddy'
   ```

   若宿主的 `modelSelection.provider` 取的是这个身份而非路由，那么 `workbuddy-global` 的模型在投影里会显示成 `provider: 'workbuddy'`，本插件的 `WORKBUDDY_PROVIDERS` 映射就会把国际版读成国内版——**显示另一个账号的余额**，是实现者注释里说的「比不显示更糟的错」。

   我追到宿主侧确认了：`dsh-llm-pi-ai/lib/index.js` 的 `listModels(provider)` 返回 `{ provider, id }`，其中 `provider` 是**注册时的路由键**；模型目录 UI 的 `selection.provider = group.id`（`dsh-client-ui-model-selection/lib/client.js`），`group.id` 来自 `providerInfo(provider).id`，而 `prepareRoutes` 强制 `info.id === provider`（路由）。WorkBuddy 注册的路由正是 `['workbuddy']` 与 `['workbuddy-global']`（`src/index.ts:2148-2149`）。

   **所以 `modelSelection.provider` 是路由 id，映射表 `{'workbuddy':'cn','workbuddy-global':'global'}` 正确。**

**如果宿主真的没有 `model` 字段，会发生什么？** 实测（T-场景 4）：余额照常显示 `WB 积分 12,345`，消耗显示 `WB 消耗 无倍率`，面板给出「会话投影里没有模型 id（只知道 provider，不足以在一份含二十多个模型的目录里挑出倍率，所以不猜）」。

**会不会出现「永远显示 无倍率」？** 不会变成不可用状态——余额那枚仍然完全正常，这正是「两枚分开」设计的好处。但**是的，如果 `model` 缺失，消耗那枚会永远显示「无倍率」**，且这是**唯一**无法自愈的降级（用户没有报错可看，也没有开关可点）。考虑到 §上面的实证，这个风险现在是低的；但它**不是零**——本机所有会话日志里都**没有一条 WorkBuddy 的 `request/header` 或 `model/selection` 记录**（我解压了 `~/.dsh/sessions` 下全部 28 个 `.zstd` 日志，`workbuddy` 零命中），所以「真实宿主跑起来会写什么」在本机**无法端到端验证**。

**兜底够不够？** 分两说：
- **技术上够**：不抛错、不显示错数字、给出可读原因、余额不受影响。
- **可观测性不够**：如果 `model` 真的缺失，用户在界面上看到的「无倍率」与「上游目录里没有这个模型」长得**一模一样**，两者都不上报。建议在 `wbSpendRows` 里把「投影里有哪些 `modelSelection` 字段」也带一行出来（`describeShape` 已有类似能力，`lib/client.js:563`），否则线上无法区分是宿主改了字段名还是上游改了目录。

### 4.3 【裁决】四类 token 等权相加 —— **这是正确口径，不是近似；偏差方向比报告说的更可控**

**结论：等权相加是**对的**（不是「为了简单而近似」），且不重复计数。取证报告 §5.3/§5.4 的两个偏差方向确实存在，但只有一个方向真正有效。**

我追到了 DSH 的投影定义 `@deepseek-ai/dsh-token-meter/lib/types/usage-projection.js`：

```js
const bucketsFrom = (usage) => ({
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
});
const pressureFrom = (usage) => usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
```

再追到 `@earendil-works/pi-ai/dist/api/openai-completions.js` 的 `parseChunkUsage`：

```js
const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
```

以及 `@deepseek-ai/dsh-token-meter/lib/types/turn-usage.js` 的一致性校验：

```js
const knownPrompt = safeSum([inputTokens, cacheReadTokens, cacheWriteTokens]);
```

**三个独立来源共同确认：`uncachedInputTokens` 已经**减掉**了缓存部分。因此**

```
uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  = (prompt_tokens − cached − cache_write) + cached + cache_write + completion_tokens
  = prompt_tokens + completion_tokens
```

**正好等于取证报告 §0.1 定义的口径（`prompt_tokens + completion_tokens`），且没有任何重复计数。** 我用数值实测反证了一遍（倍率 1、K=120000）：

```
== 1. tokens 口径（反推）==
  ok  消耗 = ≈0.10（即 12000 tok）
  ok  面板 tokens = 12.0K（= prompt 10000 + completion 2000，无重复计数）
```

（构造 `prompt_tokens=10000`，其中 `cached=6000`、`cache_write=1000`、`completion=2000`，投影四类为 `3000/6000/1000/2000`，合计 12000 = `prompt+completion`。）

**偏差方向分析（回答 Lead 的问题「偏高还是偏低、会不会抵消」）：**

| 未知项 | 若成立，估算偏向 | 依据 | 会抵消吗 |
|---|---|---|---|
| 缓存命中折价 | **偏高** | 取证报告 §5.4：实测命中率可达 99%（`7936/8008`），若折价则同一 `prompt_tokens` 实扣更少 | 部分抵消「输出更贵」 |
| 输出 token 更贵（或更便宜） | **偏低**（若更贵） | 取证报告 §5.3：全部锚点 `max_tokens=1`，输出可忽略，**没有任何数据反映输出计价** | 部分抵消「缓存折价」 |
| `reasoning` 是否计价 | **偏低**（若计价） | §5.5：结论是「不计费」但标注为 reporter-measured、本机不可复现；`pi-ai` 的 `reasoning` 已折进 `output`，DSH 的 `outputTokens` **含** reasoning | 与上面同向或反向取决于上游 |

**关键判断：两个方向不会干净地抵消，因为它们的量级由会话形态决定，不由常数决定。**

- 短对话、输出占比高 → 输出计价未知这一项主导 → **偏低估**。
- 长上下文、缓存命中率高（实测可达 99%）→ 缓存折价这一项主导 → **偏高估**。

而 DSH 的真实会话恰恰是**长上下文 + 高缓存命中 + 输出很短**（工具调用的典型形态）。所以实际偏差大概率由「缓存折价」主导 → **偏高估** → 方向偏保守（让人以为花得比实际多）。

**这与实现者 `lib/client.js:837` 注释「已知偏差，方向偏高于真实」的断言一致，我确认它成立**——但要注意它是**有条件成立**（长上下文场景），不是无条件成立。README §150 把不确定带写成「约 3.5 万 ~ 23 万，中心取 12 万」、§152-156 把两个偏差都列出来了，口径是诚实的。

一个**实际使用上的加固建议**：把 `WORKBUDDY_TOKENS_PER_CREDIT_CONSERVATIVE = 100000` 用起来会让「偏高估」更强（相对主值高估 20%）。既然实际偏差已经大概率偏高，再叠加保守档会让估算离真值更远。**当前选主值 120000 是对的，不要换成 100000**——除非目标是「宁可吓人」。实现者把保守档留着不用的理由（`lib/client.js:148`）写得对，但我认为实践中不该切。

### 4.4 【裁决】`WORKBUDDY_REFRESH_MS = 120000` 与「15s 重算不触发 fetch」—— **声明属实，代码路径与实测双重确认**

**结论：属实。** 不能只信注释，所以我既走了代码路径，也用定时器替身实测。

**代码路径**（三条，缺一不可）：

1. `WORKBUDDY_REFRESH_MS = 120000`（`lib/client.js:120`）。
2. WB 的 effect 依赖数组是 `[wbRegion]`（`lib/client.js:1264`），**不含 `sessionId`、不含用量**。所以 15 秒的用量轮询（`lib/client.js:1204` 的 `setInterval(loadUsage, USAGE_REFRESH_MS)`）只更新 `usageState`，**不会触发这个 effect 重跑**。
3. `readWorkBuddy(region)` 是唯一发请求的地方（`lib/client.js:764`），它只在 WB 的 `load()`（`:1243-1251`）里被调用；`load` 只由 `:1252` 的首次调用、`:1253` 的 120 秒定时器、`:1255` 的 `visibilitychange` 触发。**没有任何一条 15 秒路径通向它。**

而「消耗」的重算走的是纯本地路径：`usageState` 变化 → 重渲染 → `creditSpendOf(usage.totals, wbModel, wb.multipliers)`（`:1307`）→ 从 `wb.multipliers`（那个缓存下来的 `Map`）取倍率。**倍率表只在 WB 请求回来时被替换。**

**实测**（`wb-verify3.mjs`，审查 f）：

```
  ok   挂载后 1 次 fetch
  ok   3 个定时器（usage 15s / balance 60s / wb 120s）
  ok   8 次用量轮询（120 秒）后 fetch 仍为 1
  ok   这期间消耗一直是同一个数（读缓存倍率再重算）
  ok   WB 轮询后 fetch = 2
  ok   两次余额轮询不碰 WB 路由
```

**判定：通过。** 实现者声称的「15s 重算不会触发新的 fetch」**完全属实**。

附带说明两点：

- **挂载时实际建 3 个定时器**（usage / balance / wb），而 `tools/render-smoke.mjs:635` 的断言写死 `intervalCalls === 2`。这条断言能过，唯一原因是那个替身会把第三个回调**静默丢弃**（`tools/render-smoke.mjs:328-329` 的 `if (usagePoll === null) ... else balancePoll = fn` 只留两个）。这不是本次改动引入的 bug（`render-smoke.mjs` 两周未改），但它是**测试替身的一个真实盲区**，会让任何「定时器数量」类回归静默通过。建议后续修：改成数组收集并断言数量。
- **120 秒的取值本身**：比 WorkBuddy 自己的读数（`COMPOSER_CREDITS_REFRESH_INTERVAL_MS`）稀，比 DeepSeek 余额（60 秒）稀，注释里的两条约束都成立。但注意 `visibilitychange` 会补一次，切页签频繁的用户实际请求频率会比 120 秒高，这是**有意且必要**的（否则切回来看到的是旧值）。

---

## 5. 可接受的风险

以下不构成阻塞，但需要在发布说明里承认。

### 5.1 换算基准 `K = 120000` 仍是假设

取证报告自己标「置信度中」，不确定带约 3.5 万 ~ 23 万（跨 6.6 倍）。三个锚点的**模型归属是反推的**（§3.3 / §5）。
**为什么可接受**：面板明写「精度：估算值，量级可信」，胶囊带 `≈`，README §148-156 完整披露了不确定带和两个未验证方向。没有伪装成账单值，这就够了。

### 5.2 输出 token 的计价从未被验证

所有实测锚点 `max_tokens=1`，输出可忽略。长回答对话的估算**可能偏低**（README §152 已明确写出）。
**为什么可接受**：已披露；且 DSH 真实会话输出占比低，实际影响小于「缓存折价」项。

### 5.3 `model` 字段在本机无端到端实证

如 §4.2 所述，宿主的 schema 与官方消费者代码都确认 `model` 存在，但本机 28 个会话日志里**没有任何 WorkBuddy 会话**，所以「真实运行时投影里一定带 `model`」这一步是**代码证据、不是运行证据**。
**为什么可接受**：三条独立代码证据一致；且即使失败，降级行为是「余额正常 + 消耗显示无倍率」，不是崩溃、不是错数字、不是 0。
**建议**：发布后第一次在真实 WorkBuddy 会话里用时，点开「WB 消耗」面板确认「计价模型」行有值。

### 5.4 小额度消耗被向上取整放大

`creditSpendText`（`lib/client.js:922-925`）用 `Math.ceil(value*100)/100`。实测放大倍数：

| 真实积分 | 显示 | 放大 |
|---|---|---|
| 0.000733 | 0.01 | 13.6× |
| 0.003667 | 0.01 | 2.7× |
| 0.007333 | 0.01 | 1.36× |
| 0.231333 | 0.24 | 1.04× |
| 0.110000 | 0.11 | 1.00× |

**为什么可接受**：这是刻意的方向选择（`lib/client.js:916-920` 解释了：不虚报「省下了多少」），且真实 0（倍率 0）仍显示 `≈0.00`、与非零的小额（`≈0.01`）可区分。放大倍数只在小额度出现，而小额度本来就落在估算噪声里。**但要知道：读数是系统性偏高的，不是无偏估计。**

### 5.5 `selection` 有最多 15 秒的滞后

`selection` 来自 `usageState`（`lib/client.js:1224`），而 `usageState` 每 15 秒更新一次。所以用户在模型选择器里切到/切离 WorkBuddy 后，WB 胶囊最多 15 秒才出现/消失。
**为什么可接受**：胶囊出现/消失不是安全相关操作，15 秒内的表现是「维持原状」而不是「显示错数字」——最坏情况是切走后 15 秒内仍显示上一份余额（属于**同一个** region 的读数，不是另一个账号的）。区域切换（cn↔global）的保护在 `lib/client.js:1302` 用 `region` 比对，一旦 `selection` 更新就立即丢弃旧读数（实测 T-场景 22 通过）。
**建议**：若想收紧，可让 WB 的 effect 也读一次 `modelSelection` 投影（`readUsage` 已经返回它），但这会增加复杂度，收益不大。

### 5.6 上游给负数倍率时会算出负消耗

实测：`creditMultiplier: -1` + 120000 tok → `WB 消耗 ≈-1.00`。
`lib/client.js:788` 只过滤「非有限数值」，没过滤负数；`creditSpendOf:834` 只判 `undefined`。
**为什么可接受**：上游倍率表是人工维护的档位（`0 / 0.11 / 0.14 / ... / 6.67`，见取证报告 §1 证据 4），从未出现负数；且负消耗会立刻在界面上显眼得可疑。**但不值得防御**——加一行 `multiplier < 0` 过滤的成本比风险还低，若后续要动这块可以顺手加。

### 5.7 `creditsError` 的完整文案只在面板里，胶囊上只有「查询失败」

这是与既有的 DeepSeek 余额一致的做法（短原因 + 面板详情），不算缺陷。但 §3.1 让这个「面板详情」说错了话，所以修 §3.1 时顺带确认：面板「原因」行应当始终优先呈现 `wb.reason`（那个来自上游的原话），而不是从 `spend === null` 反推成因。

---

## 6. 结论

**需修复后重验。**

### 阻塞项（必须修完才能发布）

1. **§3.1** `creditsError` 时消耗面板的原因归错：把「余额读失败」讲成「上游没有这个模型的 creditMultiplier」。修文案或补一行余额状态，**行为（不显示消耗）保持不变**。

### 建议同批修（不阻塞，但同一次改动里做掉最省事）

2. **§3.2** `wbShortReason` 的 `includes('fetch')` 误伤网络错误 → 改成 `includes('没有 fetch')`。
3. **§3.3** README:143 与实际不符 → 改文档或统一判据。
4. **§3.4（流程建议）** 把 WB 的验证补进仓库：`render-smoke.mjs` 的 `setInterval` 替身改成数组收集（顺带修掉 `intervalCalls === 2` 这条会被静默绕过的断言）；`verify.mjs` 加一条「`READ` 面不得引用另一插件包名」的静态扫描。实现者声称的「30+ 条临时断言」应当入库，否则下次改动无人守。

### 发布前建议补做的两项人工确认

- 在真实 WorkBuddy 会话里点开「WB 消耗」面板，确认「计价模型」行有值（§5.3）。
- 在 `creditsError` 真实发生时（可断网模拟）确认面板原因指向余额而非倍率（§3.1 修复后）。

---

## 附 A：复跑方法

```powershell
# 仓库自带的两套（注意：都不覆盖 WB）
node tools/verify.mjs        # 17 项
node tools/render-smoke.mjs  # 115 项

# 本次独立验证（仓库外，临时目录，可删除）
node "../_verify_tmp/wb-verify3.mjs"   # 72 项：八项审查 + 边界 + 轮询 + 回归
node "../_verify_tmp/wb-verify4.mjs"   # 23 项：tokens 口径反推 + 极值 + next/lastUsed 优先级 + 回归
node "../_verify_tmp/wb-verify5.mjs"   #  3 项：向上取整与真实 0 的区分
```

三套合计 **98 项断言，0 失败**。

## 附 B：关键证据索引

| 结论 | 证据位置 |
|---|---|
| 宿主投影 `model` / `provider` 字段真实存在 | asar: `dsh-api-session-controller/lib/types/model-selection-projection.js` |
| 宿主 `next = pending ?? lastUsed` | 同上，`wire.view` |
| `modelSelection.provider` 是路由 id（不是模型身份） | asar: `dsh-llm-pi-ai/lib/index.js` `listModels`；`dsh-llm/lib/index.js` `prepareRoutes`；`dsh-connect-workbuddy/src/index.ts:2148-2149` |
| 四类 token 无重复计数 | asar: `dsh-token-meter/lib/types/usage-projection.js`；`pi-ai/dist/api/openai-completions.js` `parseChunkUsage`；`dsh-token-meter/lib/types/turn-usage.js` `knownPrompt` |
| 上游路由契约（GET / region / 回环 / 响应形状） | `dsh-connect-workbuddy/src/status-paths.ts:16,238,636-768`；`src/web-status.ts:470-479,991-1011` |
| 上游 `creditsError` 时仍带 `models[]` | `src/web-status.ts:769`；`src/status-paths.ts:719-720` |
| 上游也把 signed-out 显示成一句话 | `src/client/ComposerCredits.tsx:674-675` |
| render-smoke 未覆盖 WB | `tools/render-smoke.mjs:323-331,635` + 关键词零命中 + 文件时间戳 |
