# WorkBuddy 积分与 token 的换算基准（取证报告）

> 取证对象：`../dsh-connect-workbuddy`（同级插件目录，只读）
> 取证日期：2026-10-19
> 用途：为 `dsh-balance-readout` 新增「本对话消耗的 WorkBuddy 积分」提供可辩护的换算常量。
> 方法：只读检索 `src/`、`docs/`、`scripts/`、`tests/`、`CHANGELOG.md`，未执行任何上游请求、未修改被取证仓库。

---

## 0. 结论摘要

### 0.1 推荐换算式

```
消耗积分 ≈ creditMultiplier × tokens / 120000
```

等价写法：

```
每 1 积分 ≈ 120000 / creditMultiplier  tokens
```

（`tokens` 取 `prompt_tokens + completion_tokens`；`creditMultiplier` 即上游 `credits` 字符串 `"x0.79 credits"` 解析出的数字。）

**中心常量：`K = 120_000`。**
推导见 §3，它同时拟合了 0.72 / 0.02 / 1.4+ 三个互相矛盾的观测值，误差均在信用值两位小数的舍入带内。

### 0.2 置信度

| 命题 | 置信度 | 依据 |
|---|---|---|
| `creditMultiplier` 是「相对价格倍率」，**不是**每次调用固定扣减 | **高** | §1 |
| 上游 SSE 的 `usage` 块里确实有 `credit` 字段 | **高** | §2 |
| `credit` 与 `tokens × 倍率` 成正比 | **中高** | §3.1 |
| `K ≈ 120_000`（即每积分约 12 万 token×倍率） | **中** | §3.2，三点拟合但**倍率归属是推断** |
| `K` 的确定值（是否整数、是否分输入/输出计价） | **无法确定** | §5 |

### 0.3 如果只记一个数

- **保守方向 = 高估消耗**（让用户不敢乱花）。
- 主值 `K = 120_000`；**要求偏保守时用 `K = 100_000`**（比主值高估约 20%）。
- **不要**使用 `K = 1_250_000`（由「25000 token ≈ 0.01~0.02 积分」反推），那个数字是本报告 §4 要推翻的误读，用它会把消耗低估约 10 倍。
- **不要**把「缺失倍率」当 0（免费）处理；上游不声明倍率 ≠ 免费，见 §6.3。

---

## 1. 问题一：`creditMultiplier` 的语义

**结论：它是「价格倍率」——同一个 token 用量，按模型倍率折算成积分的系数。不是每次调用固定扣减一笔。**

证据：

1. 上游把它写成 `credits` 字符串，形如 `"x0.79 credits"` / `"x0.05"` / `"x0.00 credits"`，解析见 `src/upstream.ts:1016-1029`（`parseCreditMultiplier`）、调用点 `src/upstream.ts:1107`。
   - `x` 前缀本身就是「倍」的语义；`x0.00` 表示不收费，若为「每次固定扣减」则 `x0.00` 无意义。
2. 字段注释直接称其为 multiplier：`src/upstream.ts:89-90`（`/** Credit multiplier parsed from the upstream credits string. */ creditMultiplier?: number`）。
3. 与官方客户端同源：`CHANGELOG.md:2184` —— 「与 WorkBuddy AI 官方客户端展示的是同一个 `credits` 字段（已在其 App bundle 中确认渲染数据源一致）」。
4. 倍率分布是人可读的档位表，不是扣减额：`src/catalog.ts:52-73`（0、0.11、0.14、0.29、0.34、0.52、0.59、0.79、0.99、1.25、1.39、1.62、1.65、3.31、3.33、3.47、6.67），跨两个数量级，符合「按模型定价」而非「按次收费」。
5. **同一槽位的免费/付费两版同名模型**只能靠倍率区分：`src/upstream.ts:240-245` —— CLI 渠道给付费 `hy4-preview`（`credits: 'x0.29 credits'`），App 自己那份给免费 `hy4-preview-f`（`credits: 'x0.00 credits'`），显示名同为 "Hy4 preview"。「按次固定扣减」无法解释同名同槽两个不同价。
6. 语境佐证：`CHANGELOG.md:1418` —— 「名册上正常一次回答是 0.79x 起」。「0.79x」说的是**倍率档位**，不是 0.79 积分。

> 推论：计算积分必须**逐模型**取倍率，不能用全局常数换算。

---

## 2. 问题二：`credit` 字段到底在哪

### 2.1 它确实在 `usage` 块里

`tests/probe.spec.ts:388-397` 的夹具直接写死了形状：

```ts
expect(creditOfStream('{"usage":{"credit":0}}')).toBe(0)          // tests/probe.spec.ts:390
expect(creditOfStream('{"usage":{"credit":1.25}}')).toBe(1.25)   // tests/probe.spec.ts:391
expect(creditOfStream('{"usage":null}')).toBeUndefined()         // tests/probe.spec.ts:396
```

即上游在流末尾的 `usage` 帧里给出 `credit`，与 `prompt_tokens` / `completion_tokens` 同帧。

### 2.2 `creditOfStream()` 抓的是「全文第一个 `"credit":`」，不是限定在 usage 块内

`src/probe.ts:429-434`：

```ts
export function creditOfStream(text: string): number | undefined {
  const match = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/u.exec(text)   // src/probe.ts:430
  ...
}
```

它对**整段 SSE 文本**做正则，取第一个匹配。设计上依赖「流里只有 usage 帧带 `credit`」这一事实（`src/probe.ts:421-428` 注释：「Absent when the stream carried no `usage` block.」）。风险是若某天上游在其它帧也放了同名键，会抓错——但当前实测流里没有这种帧。

### 2.3 真实盲点：`body-report.ts` 读 usage 但**不读 credit**

`src/body-report.ts:358-375`（`usageOfChunk`）只提取三个字段：

- `prompt_tokens`（`:362`）
- `completion_tokens`（`:363`）
- `cached_tokens` / `prompt_cache_hit_tokens`（`:364-368`）

返回类型 `WorkBuddyUsageCounts`（`src/body-report.ts:336-340`）里**没有 `credit`**。

**这是本任务最重要的实现事实**：插件自己在 4.6.6 加的那套 usage 旁路（`docs/audit/ISSUE59-BILLING.md:30` 引 `src/body-report.ts:362`）拿到的是 token 数，**拿不到 credit**。因此：

- 若 `dsh-balance-readout` 想直接读「上游报的 credit」，不能复用 body-report 那条路，必须自己解析 usage 帧里的 `credit`（或从 chat 流里照 `creditOfStream` 的做法抓）。
- 若只想估算，则用 token × 倍率，不需要 credit 字段。

两条路的取舍见 §6。

### 2.4 谁真的打了 credit

- `scripts/probe-region-token-accounting.mjs:383`：`process.stdout.write(\` credit=${usage['credit'] ?? '(none)'}\n\`)` —— **唯一**同时输出 tokens 与 credit 的脚本。
- `scripts/probe-cache-convention.mjs`：只打 usage 计数器，不打 credit（通篇无 credit 输出，见 `:215-260`）。
- `scripts/probe-credits.mjs` / `probe-credits-raw.mjs`：只查**余额**（`/v2/billing/meter/get-user-resource`），不发 chat、不产 credit。

> **重大局限**：`probe-region-token-accounting.mjs` 的输出**没有存档**到仓库。仓库里找不到任何一份「tokens 与 credit 成对」的原始日志。本报告所有锚点都是 CHANGELOG / 注释里的**叙述值**，不是可复现的数据文件。这是 §0.2 置信度封顶在「中」的原因。

---

## 3. 问题三：能否反推出换算率

### 3.1 先确定 `credit` 与 token 的关系形态

`CHANGELOG.md:942` 是唯一的线性外推证据（同一句里给了两档体积的价）：

> 「成本线性上升（2.5 万 ≈ 0.72 积分，5 万 ≈ 1.4+）」

2.5 万 → 0.72，5 万 → 1.4+，即 **体积翻倍、积分翻倍**，`credit ∝ tokens`（在倍率固定时）。这与「credit 是 usage 级字段」一致，也与 §1 的「按量计价」一致。

于是模型取：

```
credit = creditMultiplier × tokens / K        （K 为待定常数）
```

### 3.2 三个锚点及其来源

| # | tokens | credit | 模型 / 倍率 | 出处 | 备注 |
|---|---|---|---|---|---|
| A | **25,023** | **0.72** | 未记录（推断 ~3.5） | `src/probe.ts:147-148`；`CHANGELOG.md:942`；`docs/ACCOUNT_POOL_PLAN.md:70`；`src/web-status.ts:142`；`src/web-status.ts:1116` | 四处独立复述同一测量 |
| B | **25,023** | **0.02** | 未记录（推断 ~0.11） | `CHANGELOG.md:1379`；`README.md:37` | 明写「健康账号、25k 输入」 |
| C | **25,023** | **≈0.01** | 未记录 | `CHANGELOG.md:391` | 明写「默认 25000 token 体积」 |
| D | **≈18** | **0～0.01** | CN 抽 `auto`/`hy4-preview`/`hy3`/`glm-5.3`/`minimax-m3`；GL 抽 3 个 | `docs/DESIGN.md:144-149`；`CHANGELOG.md:1418`；`docs/DESIGN.md:149`（余额 933→933 不变） | **最小探针**（`max_tokens:1` + `ping`），非 25k |
| E | **≈50,000** | **≈1.4+** | 同上 A | `CHANGELOG.md:942` | **外推值，非独立实测** |
| F | 8,008 | 无记录 | — | `docs/CACHE_EVIDENCE.md:40-57` | 该脚本不打 credit |
| G | 708,000 / 900 | 无记录 | — | `tests/issue59-upstream-usage.spec.ts:104,145`；`tests/issue59-body-report.spec.ts:256,265` | **测试夹具，非实测** |

### 3.3 拟合：`K = 120_000` 同时解释 A、B、E

关键观察：**A、B、C 三者 tokens 完全相同（25,023），credit 却相差 72 倍**。体积是常量，因此体积不是解释变量（详见 §4）。

设 A 与 B 是同一体积下**不同倍率模型**的读数，则：

```
credit_A / credit_B = 倍率_A / 倍率_B = 0.72 / 0.02 = 36
```

在 `src/catalog.ts:52-73` 的倍率表里，比值最接近 36 的合法对是 **3.47 : 0.11 = 31.5**（误差 14%，完全落在 `0.02 ± 0.005` 即 ±25% 的舍入带内）：

- `3.47` = `gpt-5.6-sol`（`src/catalog.ts:63`）
- `0.11` = `deepseek-v4.1-flash` 的**当前**live 倍率，见 `README.md:125`、`CHANGELOG.md:1323`（「已从 0 变为 0.11」）；注意 `src/catalog.ts:59` 里它还写着 0，静态表已过期

取 `K = 倍率_A × tokens_A / credit_A`：

```
K = 3.47 × 25023 / 0.72 = 120,530
```

三条独立检验（同一 K）：

| 检验 | 计算 | 上游/文档值 | 是否吻合 |
|---|---|---|---|
| A | 3.47 × 25023 / 120000 = **0.7236** | 0.72 | ✅ 差 0.5% |
| B | 0.11 × 25023 / 120000 = **0.02294** | 报告 0.02（两位小数） | ✅ 落入舍入带 |
| E（5万） | 3.47 × 50000 / 120000 = **1.4458** | 「1.4+」 | ✅ |

三点同时命中，是 `K ≈ 1.2×10^5` 的主要支持。

### 3.4 K 的不确定带

不引入倍率归属、只做算术约束：

- 若 A 的倍率是 1.0（而非 3.47）则 `K = 34,754`
- 若 A 的倍率是 3.47 则 `K ≈ 120,530`
- 若 A 的倍率是 6.67（`gpt-6-astra`）则 `K = 231,800`

即 **`K` 在 3.5 万 ~ 23 万之间，中心取 12 万**。跨约 6.6 倍，但这已经比「0.72 vs 0.01 差 36 倍」收敛得多。

**为什么中心值 120,000 比 34,754 更可信**：只有 120,000 能同时解释 A、B、E；34,754 只能解释 A（且必须额外假设 B 是另一套计价），会把 B 预测成 `1.0 × 25023 / 34754 = 0.72`，与实报 0.02 差 36 倍。

---

## 4. 那个 0.72 vs 0.01 的矛盾，到底是什么

### 4.1 裁决：**不是体积不同**

被取证仓库自己在两处把 0.72 绑死在「默认 25k 体积」上：

1. `src/probe.ts:147-148`（代码注释，最接近测量现场）：
   > 「Measured on the built artifact at the **DEFAULT size**: 112,713 bytes of body, and the upstream counted `prompt_tokens: 25023` at a cost of `credit: 0.72`.」
   `DEFAULT size` 即 `DEFAULT_PROBE_INPUT_TOKENS = 25_000`（`src/probe.ts:96`）。
2. `CHANGELOG.md:942`：「2.5 万 ≈ 0.72 积分」。
3. `docs/ACCOUNT_POOL_PLAN.md:70`：把 0.72 记为「每次探测」的成本。
4. `src/web-status.ts:142`、`src/web-status.ts:1116`：两处注释都写「measured `credit: 0.72` for one probe」（one probe = 默认体积探针）。

所以 **0.72 不是别的体积下的测量**。这一点 Lead 的怀疑可以排除。

### 4.2 被取证仓库自己对矛盾的两次归因，都是错的

**错误归因一：把最小探针的读数贴到 25k 体积上**

`CHANGELOG.md:391`：
> 「**本机实测**（默认 25000 token 体积）每次约 **0.01 积分**」

0.01 这个数在仓库里的真实出身是最小探针（约 18 token）：

- `docs/DESIGN.md:144-149` + `CHANGELOG.md:1418` 同一次实测，抽的是 `auto`/`hy4-preview`/`hy3`/`glm-5.3`/`minimax-m3`，`credit` 报「0～0.01」，且「探测前后余额完全不变（933 → 933）」。
- 那次探针的形状是 `max_tokens: 1` + `ping`，约 18 token（`CHANGELOG.md:1362`：「此前的探针只发 `max_tokens: 1` + `ping`（约 18 token）」）。

把 18 token 的读数搬到 25000 token 上，是**体积错配**。

**错误归因二：把倍率差异说成体积差异**

`CHANGELOG.md:391` 同句继续：「历史实测曾达 0.02~0.72/次（**体积不同**）」。

但 `CHANGELOG.md:1379` 明写 0.02 是「健康账号、**25k 输入**」；`CHANGELOG.md:942` 明写 0.72 是「**2.5 万**」。**两者体积相同**，「体积不同」这个说法与这两条直接冲突。

### 4.3 真实成因（三条，可同时成立）

1. **倍率不同**（主因）：25k 体积下，`3.47x` 模型花 0.72，`0.11x` 模型花 0.02（§3.3）。
2. **显示精度截断**：上游 credit 只到两位小数（观测值全是 0.01 / 0.02 / 0.72 / 0.79 这种）。当真实消耗 < 0.005 时一律显示 `0.00`（`docs/DESIGN.md:147` global 三个模型全报 0），真实值在 0.005~0.015 之间时显示 `0.01`。小体积下这个截断会让数字失真到无意义。
3. **不是 region**：`CHANGELOG.md:1418` 的「两个网关」与 `docs/DESIGN.md:144-147` 的 CN/GL 双列都报「0～0.01 / 0」，没有 region 差异证据。region 不是变量。

> 一句话：**同一个 25k 探针，在 x3.47 的模型上报 0.72，在 x0.11 的模型上报 0.02，在 x0.00~0.11 的模型上因截断报 0.00~0.01。三个数字都是真的，只是不是同一个模型。**

### 4.4 旁证：为什么 0.02 更可能是 x0.11 而不是免费

`docs/ACCOUNT_POOL_PLAN.md:70` 的原文自相矛盾：

> 「每次探测有真实成本（实测 `credit: 0.72`，而 v4.1-flash 的倍率为 0，实际近乎免费）」

这句话把 0.72 与「v4.1-flash 倍率 0」并列，读起来像「0.72 也近乎免费」，逻辑上不成立。实情是：v4.1-flash 的 live 倍率已从 0 变为 **0.11**（`README.md:125`、`CHANGELOG.md:1323`），0.72 不可能在它上面测出——0.72 属于高倍率模型，0.02 才属于 v4.1-flash 这一档。

---

## 5. 明确无法确定的部分

不要把这些写成确定结论：

1. **0.72 / 0.02 / 0.01 三次测量具体用的哪个模型 id**——仓库无记录。§3.3 的 `3.47 : 0.11` 是**反向拟合出来的假设**，不是实测归属。这是 `K` 从「中」往「低」滑的最大风险点。
2. **`K` 的精确值**。120,000 是拟合中心，不是上游声明的常数。可能是 2 的幂、可能是某个套餐的固定 token 额度（如 12 万 ≈ 1.2×10^5，也可能是 1/8.33e-6 之类），无证据判定。
3. **输入与输出是否同价**。现有全部锚点的 `max_tokens` 都是 1（`src/probe.ts:65`），输出 token 可忽略，因此**没有任何一条数据反映输出计价**。`K` 只被输入 token 验证过。若输出更贵，本模型会低估。
4. **cached token 是否折价**。上游缓存命中率实测可达 99%（`docs/CACHE_EVIDENCE.md:62`：「命中率 7936/8008 ≈ 99%」）。若缓存部分折价，同样的 `prompt_tokens` 实际扣费更少 ⇒ 本估算**偏高**（方向保守，可接受，但要知道偏差来源）。
5. **reasoning 是否计价**。`docs/audit/ISSUE59-BILLING.md:19,49` 的结论是「reasoning 不计入 prompt_tokens / 不计费」，但该报告自己标注为 REPORTER-MEASURED、本机不可复现。若 reasoning 计费，会低估。
6. **倍率会变**。`deepseek-v4.1-flash` 已从 0 → 0.11（`README.md:125`），`hy4-preview` live 为 0.29（`src/upstream.ts:241`）而 `src/catalog.ts:61` 仍写 0。**任何写死的倍率表都会腐烂**。
7. **`credit` 除 usage 帧外是否还出现在别处**。`creditOfStream` 的正则是全文扫（`src/probe.ts:430`），当前安全只因为流里别无同名键；未做逐帧归属验证。

---

## 6. 给 `dsh-balance-readout` 的落地建议

### 6.1 两种口径，建议先用估算

| 口径 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **估算（推荐先做）** | `积分 ≈ 倍率 × (prompt+completion tokens) / 120000` | 不依赖上游多给字段；子智能体合并、历史回放都能算 | 有 §5 的 4~6 倍不确定带 |
| **直读** | 解析 chat 流末尾 usage 帧的 `credit` 字段（照 `src/probe.ts:429-434`） | 精确、无需 K | 拿不到就退化为「—」；需要接入 adapter 流式解析；`body-report.ts` 那条路目前不读它（§2.3） |

建议：**估算为主，直读作为可选校准**。若两者同时可得，把直读值显示为真值、估算值标注「≈」。

### 6.2 常量与显示

```js
// 推荐主值
const WORKBUDDY_TOKENS_PER_CREDIT = 120_000   // 每 1 积分 ≈ 12 万 token × 倍率
// 保守档（高估消耗，宁高勿低）
const WORKBUDDY_TOKENS_PER_CREDIT_CONSERVATIVE = 100_000
```

- 显示保留 2 位小数（与上游 credit 同精度），**向上取整**而不是四舍五入——与项目既有的「余额向下取整」相反方向，理由见 `CHANGELOG.md:496`（那里向下取整是为了不虚报可花的钱；这里向上取整是为了不虚报省下的钱）。
- 读数前加「≈」，因为它确实是估算；不要伪装成账单值。

### 6.3 三个必须遵守的边界

1. **倍率缺失 ≠ 免费**。判据必须是严格 `creditMultiplier === 0`：
   - `src/account-pool.ts:547-549`：「"Free" means `creditMultiplier === 0` EXACTLY. An absent multiplier is NOT free — …treating absence as zero would silently bill real credits.」
   - `src/account-pool.ts:15-18`（模块注释）：「`creditMultiplier` 缺失不等于免费 … 把 `undefined` 当作 0 会让插件在首次刷新前把收费模型当成免费」。
   - `src/account-pool.ts:564`（实现：`if (model.creditMultiplier !== 0) continue`）。
   - `docs/ACCOUNT_POOL_PLAN.md:204` 同一规则。

   缺失时应显示「—」或按最高倍率估算，**不能按 0**。
2. **倍率表必须来自 live 目录**，不能用 `src/catalog.ts` 的静态 fallback（它已过期：`deepseek-v4.1-flash` 写 0 实为 0.11，`hy4-preview` 写 0 实为 0.29）。
3. **不要用 `K = 1_250_000`**。它是「25000 ≈ 0.02」的误读产物（§4.2），会把消耗低估约 10 倍。若有人从 `CHANGELOG.md:391` 抄这个数，务必拦下。

### 6.4 若上级要求「必须给一个数」

按「偏保守、宁可高估」的要求，取 **`K = 100_000`**：

```
消耗积分 ≈ 倍率 × tokens / 100000
```

相对拟合中心 120,000 高估 20%；相对最悲观情形（真实倍率比推断低一档）仍有约 1.2 倍余量，但**不足以覆盖 §5.3/5.5（输出计价、reasoning 计价）**——那两项若成立，任何常数都会低估。

---

## 7. 复现与反驳路径

若要把本报告的结论升级或推翻，最小验证是：

1. 用 `node scripts/probe-region-token-accounting.mjs --region cn --model <已知倍率模型>`（`scripts/probe-region-token-accounting.mjs:383` 已输出 `credit`），对**同一个模型**跑一次 10k / 25k / 50k 三档，确认 `credit` 是否线性随 tokens 增长。
2. 对**同一体积**换三个不同倍率模型（如 x0.11 / x3.47 / x6.67），确认 `credit` 比值是否等于倍率比值。
3. 两组合起来即可直接解出 `K`，无需依赖本报告的倍率归属假设。

在此之前，本报告的 `K = 120_000` 应视为**有强解释力的假设**，而非已证事实。

---

## 附：本报告引用的全部关键位置

**代码**
- `src/probe.ts:65`（`PROBE_MAX_TOKENS = 1`）
- `src/probe.ts:96`（`DEFAULT_PROBE_INPUT_TOKENS = 25_000`）
- `src/probe.ts:111`（体积档位 10k/20k/30k/50k/100k）
- `src/probe.ts:135`（`CHARS_PER_TOKEN = 4.5`）
- `src/probe.ts:147-151`（默认体积实测：112,713 B、25023 tokens、credit 0.72）
- `src/probe.ts:421-434`（`creditOfStream` 及其契约）
- `src/probe.ts:483`（成功路径为读 credit 而排空流）
- `src/probe.ts:540`（`message: \`credit ${credit}\``）
- `src/body-report.ts:336-340`（`WorkBuddyUsageCounts`：无 credit）
- `src/body-report.ts:358-375`（`usageOfChunk`：只读三个 token 字段）
- `src/upstream.ts:89-90`（`creditMultiplier` 字段）
- `src/upstream.ts:240-245`（hy4-preview x0.29 vs hy4-preview-f x0.00）
- `src/upstream.ts:1016-1029`（`parseCreditMultiplier`）
- `src/upstream.ts:1107`（从 `raw['credits']` 解析）
- `src/catalog.ts:52-73`（静态倍率表，**已过期**）
- `src/web-status.ts:142`、`src/web-status.ts:1116`（measured credit 0.72）

**文档 / 变更记录**
- `CHANGELOG.md:391`（「默认 25000 token 体积，每次约 0.01 积分」+「0.02~0.72（体积不同）」← 两处误归因）
- `CHANGELOG.md:940-942`（体积可选；「2.5 万 ≈ 0.72，5 万 ≈ 1.4+」← 线性证据）
- `CHANGELOG.md:1372-1379`（25k 表格；「一次测试报 0.02，健康账号 25k 输入」）
- `CHANGELOG.md:1418`（「credit 报 0～0.01」，余额 933→933）
- `CHANGELOG.md:2184`（倍率与官方客户端同源）
- `CHANGELOG.md:1323`（deepseek-v4.1-flash 0 → 0.11）
- `CHANGELOG.md:1362`（旧探针约 18 token）
- `docs/DESIGN.md:144-149`（最小探针 credit 表；余额不变）
- `docs/ACCOUNT_POOL_PLAN.md:70`（0.72；含自相矛盾表述）
- `docs/ACCOUNT_POOL_PLAN.md:204`（缺失倍率 ≠ 免费）
- `docs/CACHE_EVIDENCE.md:40-62`（缓存命中 7936/8008 ≈ 99%）
- `docs/audit/ISSUE59-BILLING.md:19,39,49`（reasoning 是否计费：reporter-measured，本机不可复现）
- `README.md:37`（测试成本 credit 0.02）
- `README.md:125`（deepseek-v4.1-flash 0 → 0.11）

**测试**
- `tests/probe.spec.ts:388-397`（`{"usage":{"credit":…}}` 夹具）
- `tests/issue59-upstream-usage.spec.ts:104,145`（usage 帧形状，**夹具非实测**）
- `tests/account-pool-store.spec.ts:187`（`'credit 0.01'` 字符串落盘，**夹具**）

**脚本**
- `scripts/probe-region-token-accounting.mjs:383`（唯一同时打印 tokens 与 credit 的地方）
- `scripts/probe-cache-convention.mjs:172-173`（打印模型倍率）
- `scripts/probe-credits.mjs:49`（打印模型 `credits` 字符串）
- `scripts/probe-credits-raw.mjs:1-28`（只查余额，不发 chat）
