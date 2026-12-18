/**
 * dsh-balance-readout 的浏览器半：在输入卡片下方放两枚**可点开**的读数胶囊 ——
 * 「余额 ¥xx.xx」与「本对话 ¥x.xxx」，点开各是一个明细面板；本会话选中 WorkBuddy
 * 的模型时，再多出「WB 积分 N」与「WB 消耗 ≈M」两枚（详见下面第 3 条）。
 *
 * 这几个数字的来源互不相同：
 *
 *   1. **剩余余额** 来自官方的 `account` Remote —— `@deepseek-ai/dsh-api-account-controller`
 *      把 `deepseekAccount` 服务暴露成 `remote.account` 命名空间。按生成出来的 typert 描述符，
 *      `getBalance(client)` 的参数是 `{ version, locale, timezoneOffsetSeconds }`，
 *      返回 `null` / `{ status: 'ready', value: Wallet[], bonusWallets: Wallet[] }` /
 *      `{ status: 'failed' }`，其中 `Wallet = { currency: 'CNY' | 'USD', balance: string }`。
 *      官网写明「优先扣减赠送余额」，所以胶囊上显示两者之和（可用总额），明细在点开的面板里。
 *
 *   2. **本对话已消耗** 是算出来的：DSH 里**没有任何定价数据**（asar 里 `pricePerMillion`、
 *      `costPer`、`inputPrice` 全部零命中，服务目录只有数 token 的 `tokenMeter`），所以
 *      token 用量取自会话投影，金额由下面的 PRICING 表乘出来。
 *
 *   3. **WorkBuddy 积分** 是**跨插件**读来的，两枚胶囊、三种性质：
 *      * 「WB 积分 N」= 上游只读路由报回来的 `credits.total`，**真实值**——那是本机
 *        WorkBuddy 账号此刻的余额，不是本插件能算出来的东西，所以不加 ≈；
 *      * 「WB 消耗 M」= **优先**取上游「消耗账本」里本会话（连同子会话）逐笔扣减的
 *        积分之和，那是**实测值**（上游自己记的扣减），同样不加 ≈；
 *      * 「WB 消耗 ≈M」= 账本读不到时的**退回口径**：本会话 token × 模型倍率 ÷ 换算
 *        基准，**估算值**，必须带 ≈，且面板要写明为什么没走实测。
 *      三条来源刻意分开：真实余额、实测消耗、估算消耗，任何两个揉进一个数字，都会让人
 *      以为那个数是它其实不是的东西。路由与倍率都由 `dsh-connect-workbuddy` 提供，
 *      本插件只 GET 它的只读 HTTP 路由，不 require、不写入、不依赖它是否安装
 *      （见 readWorkBuddy / readWorkBuddyConsumption 的降级说明）。
 *
 * 计价口径照官网（元 / 百万 tokens）：
 *   * 三档计费：缓存命中输入、缓存未命中输入、输出；
 *   * 空闲时段价格是高峰时段的一半；高峰 = 北京时间周一至周五（不含法定节假日）
 *     9:00–12:00 与 14:00–18:00；
 *   * 官网没有「缓存写入」这一档，这里把它并入未命中价（保守）；
 *   * 法定节假日需要一份逐年维护的日历，这里没有内置——节假日当天会按高峰价估算，
 *     略微高估（官网对节假日收的是空闲价）。
 *
 * 投影里的用量是**累计值**，没有按时间分桶，所以整段对话按「当前时段」的单价估算。
 * 跨时段的长对话会有偏差，量级仍然可信。
 */
window.__ModuleLoader__.load({
  id: 'dsh-balance-readout',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    const h = React.createElement;

    /** 注入样式元素的 id：插件装卸时成对增删。 */
    const STYLE_ELEMENT_ID = 'dsh-balance-readout-style';

    /** 用量刷新间隔（会话投影更新得比余额勤）。 */
    const USAGE_REFRESH_MS = 15000;

    /** 余额刷新间隔：每次都会打到 Platform，别太勤。 */
    const BALANCE_REFRESH_MS = 60000;

    /** 发给 account Remote 的客户端标识版本字段（schema 只要求是字符串）。 */
    const CLIENT_VERSION = 'web';

    /**
     * 官网定价（元 / 百万 tokens）。改价直接改这张表即可，刷新页面就生效。
     * 来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
     * 每档左边是空闲时段、右边是高峰时段。
     *
     * **2026-10-19 按官网逐格复核过一遍**：两张表的十二个数字全部与官方一致，无需改动。
     * 同一页上另有两条容易漏掉的规则，写在这里免得下次又要去翻：
     *
     *   1. `deepseek-flash` 的**正式模型名**是 `deepseek-flash`，对应模型版本
     *      `DeepSeek-V4.1-Flash-1017`。旧名 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp`
     *      仍可调用，但**那两个模型已下线**，请求实际由 V4.1-Flash-1017 服务、按 Flash 价格计费
     *      ——所以把 `PRICING_MODEL` 写成旧名也不会算错价，只是名字过时了。
     *   2. 网页 Search / Fetch 是**按次**计费（每千次 5 元）的独立 API。官方注明
     *      Harness / Claude Code / Codex 经服务端工具调用访问 Search/Fetch **目前不计费**，
     *      自北京时间 2026-11-01 00:00 起才按次收费。本插件只统计对话 token，
     *      **不把 Search/Fetch 计入**——从 11 月起这条口径会开始低估，届时要改这里。
     */
    const PRICING = {
      'deepseek-flash': {
        label: 'DeepSeek-V4.1-Flash-1017',
        cacheHit: { offPeak: 0.02, peak: 0.04 },
        cacheMiss: { offPeak: 1, peak: 2 },
        output: { offPeak: 4, peak: 8 },
      },
      'deepseek-v4-pro': {
        label: 'DeepSeek-V4-Pro-0813',
        cacheHit: { offPeak: 0.15, peak: 0.3 },
        cacheMiss: { offPeak: 4.5, peak: 9 },
        output: { offPeak: 13.5, peak: 27 },
      },
    };

    /**
     * 官网定义的时段边界（北京时间，整点，左闭右开）。
     *
     * 抽成数据而不是散在 `isPeakWindow` 里，因为底部栏那枚胶囊要**显示**这个边界
     * （「空闲 · 14:00 起高峰」），而显示与判定的边界必须是同一份，否则改了判定忘了改
     * 文案，界面就会开始说假话。
     */
    const PEAK_WINDOWS = [[9, 12], [14, 18]];

    /**
     * 当前按哪个模型计价。你在输入框里切换模型后，把这里改成对应的 key
     * （`deepseek-flash` 或 `deepseek-v4-pro`）。会话投影里不含模型 id，所以只能显式指定。
     */
    const PRICING_MODEL = 'deepseek-flash';

    /**
     * WorkBuddy 的 provider 路由 id → 它对应的区域。
     *
     * 照抄 `dsh-connect-workbuddy` 浏览器半里的 `WORKBUDDY_COMPOSER_PROVIDERS`
     * （那边是 TS 模块，本包不能 require 别人的 bundle，只能把这张两行的表抄过来）。
     * 两个区域的**积分互不通用**、模型目录与倍率表也各是一份，所以「读哪一边」
     * 完全由这个映射决定——猜错区域会显示另一个账号的余额，那是比不显示更糟的错。
     */
    const WORKBUDDY_PROVIDERS = {
      'workbuddy': 'cn',
      'workbuddy-global': 'global',
    };

    /**
     * WorkBuddy 插件注册的只读用量路由。
     *
     * 相对路径：浏览器里就是同源，不用拼 host/port（拼了反而在换端口时失效）。
     * 该路由自带回环来源校验，`credentials: 'same-origin'` 与 `accept` 头照抄
     * 它自己的消费者（`ComposerCredits.tsx` 的 `fetchUsage`）。
     */
    const WORKBUDDY_USAGE_PATH = '/plugins/dsh-connect-workbuddy/usage';

    /**
     * WorkBuddy 插件注册的**消耗账本**路由（同一插件，第三条只读路由）。
     *
     * 与 `WORKBUDDY_USAGE_PATH` 回答的是**两个不同的问题**：那条说「还剩多少」，这条说
     * 「花了多少」。后者是上游对自己每一笔扣减的累计，所以它是**实测值**，而不是本插件
     * 按 token 折算出来的估算。两者的区别在别人同时花同一个账号时会立刻显形——余额掉了
     * 但本会话没花，估算永远看不出来，账本看得出来。
     *
     * 与 usage 路由的契约差异（照抄对方 host 半的实现，别按 usage 的判据套）：
     *   * **没有 `ok` 字段**——200 的文档本身就是答案，判据只能是「HTTP 2xx + 形状对」；
     *   * 账本没接入时回 **503**（不是空数组），「这里没量过」和「量过是 0」语义不同；
     *   * 老版本宿主根本没有这条路由，回 **404**——那正是「退回估算」的主路径。
     */
    const WORKBUDDY_CONSUMPTION_PATH = '/plugins/dsh-connect-workbuddy/consumption';

    /**
     * 本插件 host 半注册的精确用量路由。
     *
     * 与 `WORKBUDDY_USAGE_PATH` 同一套约定：相对路径、同源、只读。host 半回放会话日志，
     * 返回「按 (provider, model, 峰/闲) 分好桶的逐笔用量」，浏览器半按桶各自乘价。
     *
     * **路径必须与 `lib/index.js` 的 `USAGE_ROUTE` 逐字一致**——两半是分开加载的，
     * 改一处忘改另一处就只会得到 404，然后静静地退回估算，看不出任何报错。
     */
    const EXACT_USAGE_PATH = '/plugins/dsh-balance-readout/usage';
    /**
     * WB 积分余额的刷新间隔。
     *
     * 两个约束同时成立才取这个值：
     *   1. **不比余额那枚更勤**（`BALANCE_REFRESH_MS` 是 60 秒）——本路由虽然只读，
     *      但每读一次都要替我们去问一次上游，别让一枚读数变成常驻流量；
     *   2. **比它更稀**——积分是「几次模型调用才挪一点」的量，WorkBuddy 自己的
     *      读数就是五分钟一轮（`COMPOSER_CREDITS_REFRESH_INTERVAL_MS`）。
     *
     * 两分钟是这两者之间的折中：刚聊完一轮，余额最多两分钟后跟上。
     *
     * 注意**倍率表与余额共用这一次请求**：同一个文档里既有 `credits` 又有 `models[]`。
     * 所以「WB 消耗」每 15 秒重算时只读缓存下来的倍率表，绝不为了重算消耗再发一次
     * 请求——那会让一枚本地可算的读数变成 15 秒一次的上游流量。
     */
    const WORKBUDDY_REFRESH_MS = 120000;

    /**
     * 换算基准：**每 1 积分 ≈ 12 万 token × 倍率**。
     *
     * 换算式：`消耗积分 ≈ creditMultiplier × tokens / WORKBUDDY_TOKENS_PER_CREDIT`
     *
     * 上游只给倍率、不给绝对单价（`creditMultiplier` 是个相对数字，模型菜单里写作
     * `x3.31`），所以「倍率 → 积分」还需要一个基准。这个常量因此是本插件第二个
     * 「外部事实」型数据，与 PRICING 同类：抄错不报任何错，只会渲染一个看似合理的错数字。
     *
     * 依据：`docs/WORKBUDDY-CREDIT-BASIS.md`（取证报告），置信度**中**。
     * 它拟合了 25k token 探针在 x3.47 模型上 0.72 积分、在 x0.11 模型上 0.02 积分、
     * 50k 上 1.4+ 三个观测点（误差都在上游两位小数的舍入带内）。报告自己标明了
     * 拟合的薄弱处：那三次测量分别用的哪个模型**没有记录**，倍率归属是反推出来的。
     *
     * 所以这个数是「有强解释力的假设」，不是已证事实。胶囊上必须带 ≈。
     */
    const WORKBUDDY_TOKENS_PER_CREDIT = 120000;

    /**
     * 保守档：每 1 积分按 10 万 token 算（比主值高估消耗约 20%）。
     *
     * 留着不用的理由：估算测不准时，两个方向的代价不对称——**高估**让人以为花得比
     * 实际多，最坏是心疼；**低估**让人以为还剩很多，可能在真该收手时继续跑。
     * 想切保守口径时把上面那行的值换成这个常量即可（或者直接写这个常量名），
     * 别的地方一行都不用动。
     */
    const WORKBUDDY_TOKENS_PER_CREDIT_CONSERVATIVE = 100000;

    /*
     * ⚠ 不要用 1250000 这个值。
     *
     * 它是从「25 000 token ≈ 0.01~0.02 积分」反推出来的，而那两个读数其实是
     * `max_tokens: 1` 的最小探针（约 18 token）测到的，被错贴到了 25k 体积上。
     * 照它算会把消耗**低估约 10 倍**——正是上面说的「低估比高估危险」那一侧。
     * 详见 `docs/WORKBUDDY-CREDIT-BASIS.md` 的 §4.2 / §6.3。
     * 这条注释存在的唯一目的，是防止以后有人照仓库里那份变更记录「修正」成那个值。
     */

    /** 面板与触发按钮顶边的间距（照抄官方 stat-dialog 的 PANEL_GAP）。 */
    const PANEL_GAP = 8;

    /** 面板与视口边缘保持的距离（官方 PANEL_MARGIN）。 */
    const PANEL_MARGIN = 12;

    /** 尚未定位时的测量样式：先隐藏但仍参与布局，量到真实尺寸再算位置。 */
    const MEASURE_STYLE = { visibility: 'hidden', left: 0, top: 0 };

    /**
     * 样式逐条对齐官方那排读数胶囊（`@deepseek-ai/dsh-client-ui-chat` 的 StatsPills，
     * 容器带 `data-composer-stats` 属性）以及它的浮动面板（`stat-dialog.module.css`）。
     *
     * 官方类名是 CSS Modules 哈希（形如 iq1doa_pill、Xt1eiG_panel），应用一升级就变，
     * 所以这里**照抄规格、不复用类名**。抄过来的关键几条：
     *
     *   胶囊：font-size calc(var(--dsh-content-font-size-secondary, 13px) - 1px)；
     *         color var(--dsw-alias-label-tertiary)；background 0 0；border none；
     *         border-radius 999px；gap 6px；padding 1px 8px；图标 14×14
     *   容器：justify-content center；gap 12px
     *   面板：position fixed；z-index 1100；background var(--dsw-specific-menu)；
     *         box-shadow var(--dsw-elevation-prominent)；padding 16px；font-size 12px
     *   明细：grid minmax(76px, auto) / minmax(0, 1fr)；dd 右对齐 + tabular-nums
     *
     * 第一版自绘了一个「有底色 + 有边框」的胶囊，跟旁边那几个明显不是一套。
     */
    const STYLE = [
      '.dsd-meter-root {',
      '  box-sizing: border-box;',
      '  min-width: 0;',
      '  max-width: 100%;',
      '  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);',
      '  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));',
      '  justify-content: center;',
      '  gap: 12px;',
      '  display: flex;',
      '}',
      '.dsd-meter-anchor { min-width: 0; display: inline-flex; }',
      '.dsd-meter-pill {',
      '  box-sizing: border-box;',
      '  max-width: 100%;',
      '  color: var(--dsw-alias-label-tertiary);',
      '  font: inherit;',
      '  font-variant-numeric: tabular-nums;',
      '  line-height: inherit;',
      '  white-space: nowrap;',
      '  background: 0 0;',
      '  border: none;',
      '  border-radius: 999px;',
      '  align-items: center;',
      '  gap: 6px;',
      '  padding: 1px 8px;',
      '  display: inline-flex;',
      '  transition: color 140ms ease;',
      '}',
      '.dsd-meter-pill svg { flex: none; width: 14px; height: 14px; }',
      '.dsd-meter-label { text-overflow: ellipsis; min-width: 0; overflow: hidden; }',
      '.dsd-meter-sep { color: var(--dsw-alias-separator-primary); margin: 0 6px; }',
      '.dsd-meter-alert { color: var(--dsw-alias-state-error-primary); }',
      // 时段那枚的颜色：高峰红、空闲绿。
      //
      // 两个令牌都取自官方主题（`--dsw-alias-state-error-primary` / `-success-primary`），
      // 不是自定义色值——深色/浅色主题下它们各自有正确取值，写死 #e00 / #0a0 会在
      // 某个主题里变得刺眼。选用「状态色」而不是「标签色」是有意的：这两个颜色在
      // 官方语义里就是「需要注意 / 一切正常」，与「现在贵 / 现在便宜」同构。
      '.dsd-meter-peak { color: var(--dsw-alias-state-error-primary); }',
      '.dsd-meter-offpeak { color: var(--dsw-alias-state-success-primary); }',
      '.dsd-meter-weak { color: var(--dsw-alias-label-caption); }',

      // 触发按钮：官方可点开的 pill 在悬停与展开时给背景高亮（原版不可点的那几枚没有）。
      'button.dsd-meter-pill { cursor: pointer; }',
      'button.dsd-meter-pill:hover, button.dsd-meter-pill[aria-expanded="true"] {',
      '  background: var(--dsw-alias-interactive-bg-hover);',
      '  color: var(--dsw-alias-label-secondary);',
      '}',

      // 浮动面板：规格照抄官方 stat-dialog 的 Xt1eiG_panel 一组规则。
      '.dsd-meter-panel {',
      '  position: fixed;',
      '  z-index: 1100;',
      '  box-sizing: border-box;',
      '  border: 0;',
      '  border-radius: var(--dsw-radius-lg);',
      '  background: var(--dsw-specific-menu);',
      '  backdrop-filter: var(--dsw-menu-backdrop-filter);',
      '  box-shadow: var(--dsw-elevation-prominent);',
      '  color: var(--dsw-alias-label-secondary);',
      '  cursor: default;',
      '  width: max-content;',
      '  min-width: min(240px, calc(100vw - 24px));',
      '  max-width: min(420px, calc(100vw - 24px));',
      '  padding: 16px;',
      '  font-size: 12px;',
      '  line-height: 18px;',
      // 面板高过可用空间时由定位逻辑给出 maxHeight，这里允许内部滚动，别让明细被切掉。
      '  overflow-y: auto;',
      '  overscroll-behavior: contain;',
      '  animation: dsd-meter-pop 140ms cubic-bezier(0.22, 1, 0.36, 1) both;',
      '}',
      '@keyframes dsd-meter-pop { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }',
      '.dsd-meter-panel-title {',
      '  display: flex; justify-content: space-between; gap: 16px;',
      '  margin-bottom: 8px; font-weight: 500;',
      '  color: var(--dsw-alias-label-primary);',
      '}',
      '.dsd-meter-panel-titlelabel { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }',
      '.dsd-meter-panel-titlelabel svg { flex: none; width: 14px; height: 14px; }',
      '.dsd-meter-panel-rule { border-top: 0.5px solid var(--dsw-alias-border-l2); margin-bottom: 10px; }',
      '.dsd-meter-panel-details {',
      '  display: grid;',
      '  grid-template-columns: minmax(76px, auto) minmax(0, 1fr);',
      '  gap: 6px 16px;',
      '  margin: 0;',
      '  color: var(--dsw-alias-label-tertiary);',
      '}',
      '.dsd-meter-panel-details dt, .dsd-meter-panel-details dd { min-width: 0; margin: 0; }',
      '.dsd-meter-panel-details dd {',
      '  color: var(--dsw-alias-label-secondary);',
      '  font-variant-numeric: tabular-nums;',
      '  text-align: right;',
      '}',

      '@media (prefers-reduced-motion: reduce) {',
      '  .dsd-meter-pill { transition: none; }',
      '  .dsd-meter-panel { animation: none; }',
      '}',
    ].join('\n');

    /** 14×14 线性图标的公共外壳（与官方胶囊里的图标同尺寸、同描边风格）。 */
    function glyph(children) {
      return h('svg', {
        viewBox: '0 0 14 14',
        'aria-hidden': true,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, children);
    }

    /** 余额：一枚硬币，中间是「¥」。 */
    function IconCoin() {
      return glyph([
        h('circle', { key: 'c', cx: 7, cy: 7, r: 5.4 }),
        h('path', { key: 'a', d: 'M4.9 4.9 7 7.5l2.1-2.6' }),
        h('path', { key: 'b', d: 'M7 7.5v2.7' }),
        h('path', { key: 'e', d: 'M5.3 8.1h3.4' }),
        h('path', { key: 'd', d: 'M5.3 9.4h3.4' }),
      ]);
    }

    /** 本对话消耗：一条向下的折线。 */
    function IconSpend() {
      return glyph([
        h('path', { key: 'a', d: 'M2.4 4.6 5.5 7.7l2.2-2.2 3.9 3.9' }),
        h('path', { key: 'b', d: 'M11.6 6.6v2.8H8.8' }),
      ]);
    }

    /**
     * WorkBuddy 积分：一枚六角星（积分在很多客户端里就是这个记号）。
     *
     * 刻意不复用 IconCoin：那枚是「¥」，和积分不是同一种钱，混用会让人以为
     * 积分能按某个汇率折成人民币。
     */
    function IconCredit() {
      return glyph([
        h('path', { key: 'a', d: 'M7 1.9 8.5 5.5l3.6 1.5-3.6 1.5L7 12.1 5.5 8.5 1.9 7l3.6-1.5z' }),
      ]);
    }

    /**
     * WB 消耗：一条向右上的虚线式折线（表示「换出来的」）。
     *
     * 与深色实线那枚 IconSpend 的区别是虚线与末端小圆点：让两枚「消耗」在
     * 一眼扫过时就能分开，而不是靠读文字。
     */
    function IconCreditSpend() {
      return glyph([
        h('path', { key: 'a', d: 'M2.2 10.4 5 7.9', strokeDasharray: '1.6 1.6' }),
        h('path', { key: 'b', d: 'M6.6 6.6 9.2 4.4', strokeDasharray: '1.6 1.6' }),
        h('circle', { key: 'c', cx: 11, cy: 3, r: 1.5 }),
      ]);
    }

    /** 时段：一只钟，指针指向「现在」。 */
    function IconClock() {
      return glyph([
        h('circle', { key: 'c', cx: 7, cy: 7, r: 5.4 }),
        h('path', { key: 'a', d: 'M7 4.2V7l2 1.6' }),
      ]);
    }

    /** 把样式装进文档；返回卸载函数。 */
    function installStyle() {
      if (typeof document === 'undefined' || document === null) return () => {};
      if (document.getElementById(STYLE_ELEMENT_ID) === null) {
        const element = document.createElement('style');
        element.id = STYLE_ELEMENT_ID;
        element.textContent = STYLE;
        document.head.appendChild(element);
      }
      return () => {
        const element = document.getElementById(STYLE_ELEMENT_ID);
        if (element !== null) element.remove();
      };
    }

    /** 把任意异常载荷（字符串 / Error / 对象）压成一句能直接显示的话。 */
    function describeError(value) {
      if (value === null || value === void 0) return '未提供原因';
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.message;
      if (typeof value === 'object') {
        if (typeof value.message === 'string' && value.message.length > 0) return value.message;
        if (typeof value.error === 'string' && value.error.length > 0) return value.error;
        try {
          const text = JSON.stringify(value);
          return typeof text === 'string' ? text : String(value);
        } catch (error) {
          return Object.prototype.toString.call(value);
        }
      }
      return String(value);
    }

    /**
     * Remote 返回值可能是 `{ ok, value }` 包装，也可能已经是裸值。
     *
     * 这里**必须区分两种「没有值」**：成功但值为空，与失败（`{ ok: false, error }`）。
     * 早先的实现把 `{ ok: false }` 一并折成 `undefined`，于是「Remote 调用失败」和
     * 「真的没登录」走了同一个分支，胶囊上统一显示「未登录」——真正的原因被吞掉了。
     * 所以失败时返回 `{ failed: true, reason }`，由调用方拼成一句带原因的文案。
     */
    function unwrap(result) {
      if (result === null || result === void 0) return void 0;
      if (typeof result === 'object' && typeof result.ok === 'boolean') {
        if (result.ok) return result.error === void 0 ? result.value : { failed: true, reason: describeError(result.error) };
        return { failed: true, reason: describeError(result.error) };
      }
      return result;
    }

    /** 调用失败时统一成这个前缀，面板「原因」行里能看到 Remote 给的真实原因。 */
    function remoteFailureReason(reason) {
      return 'Remote 调用失败：' + reason;
    }

    /**
     * 取一个客户端服务。
     *
     * 两条路都走：`ctx.get(name)` 是**可选读取**——服务缺席时返回 undefined 而不是抛错，也不受
     * `inject` 约束；`ctx[name]` 则要求名字写在 inject 里，否则抛
     * `cannot get property "X" without inject`。先试前者，拿不到再退到属性访问。
     *
     * 这样本包就不会因为「账户服务恰好没挂载」而整个不激活：余额读不到时只是那一枚胶囊
     * 显示原因，用量那枚照常工作。
     */
    function serviceOf(ctx, key) {
      if (ctx === null || ctx === void 0) return void 0;
      if (typeof ctx.get === 'function') {
        try {
          const value = ctx.get(key);
          if (value !== void 0 && value !== null) return value;
        } catch (error) {
          /* 落到属性访问 */
        }
      }
      try {
        const value = ctx[key];
        return value === void 0 ? void 0 : value;
      } catch (error) {
        return void 0;
      }
    }

    /**
     * 是否处于官网定义的「高峰时段」：北京时间工作日 9:00–12:00 与 14:00–18:00。
     * 空闲时段的价格是高峰的一半。「工作日」由 {@link isWorkday} 判定：法定节假日
     * （即使落在周一到周五）收空闲价，调休补班的周末照常收高峰价。
     *
     * 边界来自 {@link PEAK_WINDOWS}，与底部栏那枚胶囊显示的是同一份。
     */
    function isPeakWindow(now) {
      // 先把本地时间换算到北京时间（UTC+8）再判断星期与小时。
      const beijing = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
      if (!isWorkday(beijing)) return false;
      const hour = beijing.getHours();
      return PEAK_WINDOWS.some(([from, to]) => hour >= from && hour < to);
    }

    /**
     * 2026 年法定节假日与调休补班日（北京时间按日计）。
     *
     * 依据《国务院办公厅关于 2026 年部分节假日安排的通知》（国办发明电〔2025〕7 号，
     * 2025-11-04 发布，中国政府网原文）：https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
     *
     * `HOLIDAYS_2026` 只需要列出**落在周一至周五**的放假日子：周末本来就按假日处理，
     * 写进表里是冗余。但 4/4（周六）、5/2（周六）这类「法定假日本体恰逢周末」的日子
     * 不在表里——它们由星期判定兜住，结果一致。
     *
     * **年份边界**：这张表只覆盖 2026。2027 年的安排通常在 2026 年 11 月由国务院办公厅
     * 发布，届时照同样格式追加一张 `HOLIDAYS_2027` 并把查找函数改成跨年合并即可——
     * 在那之前，2027-01-01 起查不到的日期一律退回「周一至周五即工作日」的旧口径，
     * 假日会**略微高估**成高峰价，不会反向低估。宁高估不低估：这是估算口径一贯的方向。
     */
    const HOLIDAYS_2026 = [
      '2026-01-01', '2026-01-02', '2026-01-03', // 元旦：1/1–1/3 放假，1/4（周日）上班
      '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-23', // 春节：2/15–2/23 中落在工作日的六天
      '2026-04-06', // 清明：4/4–4/6（4/4、4/5 本是周末）
      '2026-05-01', '2026-05-04', '2026-05-05', // 劳动节：5/1–5/5（5/2、5/3 本是周末）
      '2026-06-19', // 端午：6/19–6/21（6/20、6/21 本是周末）
      '2026-09-25', // 中秋：9/25–9/27（9/26、9/27 本是周末）
      '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07', // 国庆：10/1–10/7（10/3、10/4 本是周末）
    ];
    /** 2026 年调休补班的周末（这些周六/周日要上班，按工作日收高峰价）。 */
    const WORKDAYS_2026 = [
      '2026-01-04', // 元旦调休：周日上班
      '2026-02-14', '2026-02-28', // 春节调休：两个周六上班
      '2026-05-09', // 劳动节调休：周六上班
      '2026-09-20', '2026-10-10', // 国庆调休：周日、周六上班
    ];

    /**
     * 北京时间某一天是不是「计价意义的工作日」：法定假日收空闲价、调休补班的周末收高峰价。
     *
     * 判定顺序不能倒：先查两张表（表是**全量事实**，覆盖周末与工作日两种可能），表里
     * 没有的日期才退回周一至周五的默认口径。反过来先看星期再查表，「补班的周六」会被
     * 星期判定提前放行成假日——方向恰好拧反。
     *
     * `beijing` 必须是**已经换算到北京时间**的 Date（调用方 `isPeakWindow` 已做换算）。
     * 年份不在 2026 时直接走默认口径（见 `HOLIDAYS_2026` 注释里的年份边界说明）。
     */
    function isWorkday(beijing) {
      // 月份与日期都补零拼成 `YYYY-MM-DD`：`getMonth()` 是 0 起、`getDate()` 是 1 起，偏移不同。
      const iso = beijing.getFullYear() + '-' + String(beijing.getMonth() + 1).padStart(2, '0') + '-' + String(beijing.getDate()).padStart(2, '0');
      if (HOLIDAYS_2026.includes(iso)) return false;
      if (WORKDAYS_2026.includes(iso)) return true;
      const weekday = beijing.getDay();
      return weekday !== 0 && weekday !== 6;
    }

    /** 补齐两位，只用于时段文案：`9` → `09:00`。 */
    function clockOf(hour) {
      return (hour < 10 ? '0' : '') + String(hour) + ':00';
    }

    /**
     * 底部栏那枚「时段」胶囊的文字：**现在是什么价**，以及**下一次切换在什么时候**。
     *
     * 为什么要显示「下一次切换」而不是只写『高峰/空闲』：价格差一倍，用户看到
     * 「空闲」时最想知道的是「还能便宜多久」。只写状态的话，这个信息要么去官网查，
     * 要么自己在心里对着 9/12/14/18 四个数字算。
     *
     * 边界状态必须写清，否则会误导：
     *   * 周末 / 工作日之外 → `空闲 · 周一 09:00 起高峰`（不是「今天」）
     *   * 高峰中        → `高峰 · 12:00 起空闲`（当天剩余的那个窗口边界）
     *   * 空闲中        → `空闲 · 14:00 起高峰`（当天下一个窗口）
     *   * 当天没有下一个边界（周五晚、或工作日 18:00 之后）→ 指向下一个工作日 09:00
     *
     * 返回 `{ peak, text, detail }`：`text` 是胶囊上那行短的，`detail` 是面板里的完整口径。
     */
    function peakWindowState(now) {
      const beijing = new Date(now.getTime() + (now.getTimezoneOffset() + 480) * 60000);
      const peak = isPeakWindow(now);
      const hour = beijing.getHours();
      const weekday = beijing.getDay();
      const workday = isWorkday(beijing);
      const dayName = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][weekday];

      /**
       * 下一个边界。三种情况分开算，因为「下一次」在哪一天不一样：
       *   * 高峰中 → 当前窗口的结束点（同一天）
       *   * 工作日空闲中且有晚于当前小时的窗口 → 当天那个窗口的起点
       *   * 其余（假日 / 周末 / 18:00 之后）→ 下一个**计价意义**的工作日的 09:00
       *
       * 「下一个工作日」用日历逐日找而不是按星期推：春节连着 9 天假，周五傍晚之后
       * 「下一个工作日」可能是 9 天后的周一，按 `+3 天 = 周一` 推会把假日说成工作日。
       * 上限设 16 天（比最长连假 9 天 + 一个周末还宽），到头了说明日历有洞，按星期
       * 兜底——宁可在措辞上保守，也不能空转。
       */
      let nextLabel = '';
      if (peak) {
        const window = PEAK_WINDOWS.find(([from, to]) => hour >= from && hour < to);
        nextLabel = clockOf(window === void 0 ? 18 : window[1]) + ' 起空闲';
      } else if (workday && PEAK_WINDOWS.some(([from]) => hour < from)) {
        const upcoming = PEAK_WINDOWS.find(([from]) => hour < from);
        nextLabel = clockOf(upcoming[0]) + ' 起高峰';
      } else {
        // 逐日向后找第一个工作日（从「明天」开始，今天已经不在高峰窗口里了）。
        let daysAhead = 0;
        for (let step = 1; step <= 16; step += 1) {
          const candidate = new Date(beijing.getTime() + step * 86400000);
          if (isWorkday(candidate)) {
            daysAhead = step;
            break;
          }
        }
        // 16 天都没找到：日历表的年份边界到了。按旧口径（周末跳周一）兜底。
        if (daysAhead === 0) {
          daysAhead = weekday === 5 ? 3 : (weekday === 6 ? 2 : 1);
        }
        const nextWorkday = new Date(beijing.getTime() + daysAhead * 86400000);
        // 相对说法比绝对日期好读：「明天」「周一（2月16日）」而不是干巴巴一个日期。
        const sameWeek = daysAhead <= (7 - weekday) % 7 || daysAhead === 1;
        const nextDayName = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][nextWorkday.getDay()];
        const nextDate = (nextWorkday.getMonth() + 1) + '月' + nextWorkday.getDate() + '日';
        nextLabel = (daysAhead === 1 ? '明天 ' : sameWeek ? '' : nextDayName + '（' + nextDate + '） ')
          + '09:00 起高峰';
      }

      const text = peak ? '高峰' : '空闲';
      const detail = peak
        ? '当前在高峰时段，单价为空闲时段的 2 倍；' + nextLabel + '进入空闲价。'
        : '当前在空闲时段，单价为高峰时段的一半；' + nextLabel + '恢复高峰价。';
      return { peak, text, detail, nextLabel, workday, dayName };
    }

    /**
     * 从钱包数组里挑一个（优先人民币）。
     *
     * 注意口径：每侧**只取一个**钱包，同一侧挂着多个币种时只会显示被选中的那一个。
     * 「不同币种不相加」保证的是不会把两个币种混成一个数字，不是「列出全部钱包」。
     */
    function pickWallet(wallets) {
      if (!Array.isArray(wallets) || wallets.length === 0) return null;
      const wallet = wallets.find((item) => item !== null && typeof item === 'object' && item.currency === 'CNY') ?? wallets[0];
      if (wallet === null || typeof wallet !== 'object') return null;
      // `Number()` 太宽：`''`、`'  '`、`null`、`[]` 都会变成 0，于是「读不到余额」被渲染成
      // 「余额 ¥0.00」并进入低余额警示色——比不显示更糟。只认有限数值或**非空数字字符串**。
      const raw = wallet.balance;
      let amount = null;
      if (typeof raw === 'number' && Number.isFinite(raw)) amount = raw;
      else if (typeof raw === 'string' && raw.trim().length > 0 && Number.isFinite(Number(raw))) amount = Number(raw);
      if (amount === null) return null;
      return { currency: typeof wallet.currency === 'string' ? wallet.currency : 'CNY', amount };
    }

    /**
     * 把一批钱包按币种分组聚合：同一币种求和，**不同币种绝不相加**。
     *
     * 早先的实现直接把充值钱包与赠送钱包的 `amount` 相加，再把账户币种当成符号——
     * 一个人民币钱包加一个美元钱包会算出「$20.00」这种毫无意义的数字。币种不同就分开列。
     */
    function groupWallets(wallets) {
      const groups = [];
      for (const wallet of Array.isArray(wallets) ? wallets : []) {
        if (wallet === null || wallet === void 0) continue;
        const found = groups.find((group) => group.currency === wallet.currency);
        if (found === void 0) groups.push({ currency: wallet.currency, amount: wallet.amount });
        else found.amount += wallet.amount;
      }
      return groups;
    }

    /** 把一个分组列表渲染成 `¥20.00` 或 `¥15.00 + $5.00`（多币种分别显示，不求和）。 */
    function formatGroups(groups, digits) {
      if (groups.length === 0) return '—';
      return groups.map((group) => symbolOf(group.currency) + money(group.amount, digits)).join(' + ');
    }

    /** 读账户余额：充值钱包 + 赠送钱包。 */
    async function readBalance(ctx) {
      const account = serviceOf(ctx, 'remote.account');
      if (account === void 0 || typeof account.getBalance !== 'function') {
        return { ok: false, reason: '账户服务不可用（remote.account 未注入或未挂载）' };
      }
      try {
        const payload = unwrap(await account.getBalance({
          version: CLIENT_VERSION,
          locale: typeof navigator === 'object' && navigator !== null && typeof navigator.language === 'string'
            ? navigator.language
            : 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        }));
        // Remote 自己报了失败：这条原因必须原样带出去，不能折成「未登录」。
        if (payload !== null && typeof payload === 'object' && payload.failed === true) {
          return { ok: false, reason: remoteFailureReason(payload.reason) };
        }
        if (payload === null || payload === void 0) return { ok: false, reason: '未登录，或账户凭据已失效' };
        if (payload.status === 'failed') return { ok: false, reason: '平台查询失败' };
        if (payload.status !== 'ready') return { ok: false, reason: '账户状态未知：' + String(payload.status) };
        return { ok: true, paid: pickWallet(payload.value), bonus: pickWallet(payload.bonusWallets) };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }

    /**
     * 一个对象有多像「token 用量合计」：数它有几个特征字段。
     *
     * 按特征认而不是按名字认，是因为投影的包装层数在不同版本里变过
     * （`{ tokenUsage: { totals } }`、`{ tokenUsage: { val: { totals } } }`、`{ tokenUsage: totals }`……），
     * 而合计本身的字段名很稳定。`sessionStats` 那种投影带的是 `decodeTokens`，撞不上这几个字段。
     *
     * 分两档用：**认名字时**只要 ≥1（名字已经指明了）；**按特征兜底时**要 ≥2，
     * 免得把别处嵌套的历史用量误当成这一段对话的合计。
     */
    function totalsScore(node) {
      if (node === null || typeof node !== 'object') return 0;
      let score = 0;
      if (typeof node.outputTokens === 'number') score += 1;
      if (typeof node.cacheReadTokens === 'number') score += 1;
      if (typeof node.uncachedInputTokens === 'number') score += 1;
      if (typeof node.cacheWriteTokens === 'number') score += 1;
      return score;
    }

    /**
     * 从会话投影里挖出 token 用量合计。
     *
     * `remote.session.projections({ sessionId })` 返回 `{ asOfSeq, values }`；`values` 是
     * 「投影名 → 值」的映射，在 typert 描述符里它是 `z.intersection(z.object({...固定字段}), z.record(...))`
     * ——也就是**开放的**，投影名不会出现在 schema 里，所以只能靠运行时认。
     *
     * 三步走：认名字（`tokenUsage.totals` / `.val.totals`）→ 认名字但已剥壳（`tokenUsage` 本身）
     * → 按特征兜底（任何带 `outputTokens` 这类字段的对象）。都挖不到就返回 null：
     * 宁可不显示，也不显示一个错的数字。
     */
    function extractTotals(projection) {
      const seen = new Set();
      let fallback = null;
      const visit = (node, depth) => {
        if (node === null || typeof node !== 'object' || depth > 6 || seen.has(node)) return null;
        seen.add(node);
        const direct = node.tokenUsage;
        if (direct !== null && typeof direct === 'object') {
          if (totalsScore(direct) >= 1) return direct;
          if (totalsScore(direct.val) >= 1) return direct.val;
          const wrapped = direct.totals
            ?? (direct.val !== null && typeof direct.val === 'object' ? direct.val.totals : void 0);
          if (wrapped !== null && wrapped !== void 0 && typeof wrapped === 'object') return wrapped;
        }
        if (fallback === null && totalsScore(node) >= 2) fallback = node;
        for (const key of Object.keys(node)) {
          const found = visit(node[key], depth + 1);
          if (found !== null) return found;
        }
        return null;
      };
      return visit(projection, 0) ?? fallback;
    }

    /**
     * 读不到用量时，把实际收到的形状描出来（只做一层，且截断）。
     * 这段文字只出现在面板的「原因」里，用来远程判断是包装层数变了还是压根没这个投影。
     */
    function describeShape(payload) {
      if (payload === null || payload === void 0) return '（收到空值）';
      if (typeof payload !== 'object') return '（收到 ' + typeof payload + '）';
      const keys = Object.keys(payload).slice(0, 6).join(', ');
      const values = payload.values;
      const inner = values !== null && values !== void 0 && typeof values === 'object'
        ? '，values 里有 ' + Object.keys(values).slice(0, 12).join(', ')
        : '，且没有 values';
      return '（顶层键：' + keys + inner + '）';
    }

    /** 取投影返回里的「投影名 → 值」映射；有些版本是平铺的，那就用顶层本身。 */
    function valuesOf(payload) {
      if (payload === null || typeof payload !== 'object') return null;
      const values = payload.values;
      if (values !== null && values !== undefined && typeof values === 'object') return values;
      return payload;
    }

    /**
     * 从投影值里取出子智能体的会话 id。
     *
     * 运行时形态是**数组、元素用 `id`**：官方 `dsh-api-session-controller` 自己就是这么找的
     * （`projectionStores.get(parentId).values().subagentCatalog.find(e => e.id === sessionId)`）。
     * 持久化缓存里则是 `{ head: { values: [{ childId }] } }`（分页封装 + 字段改名）。
     * 两种都认，认不出就返回空数组——绝不猜。
     */
    function extractSubagentIds(values) {
      if (values === null || typeof values !== 'object') return [];
      const catalog = values.subagentCatalog;
      if (catalog === null || catalog === undefined) return [];
      const rows = Array.isArray(catalog) ? catalog
        : Array.isArray(catalog.values) ? catalog.values
          : (catalog.head !== null && catalog.head !== undefined && typeof catalog.head === 'object' && Array.isArray(catalog.head.values))
            ? catalog.head.values
            : [];
      const ids = [];
      for (const row of rows) {
        if (row === null || typeof row !== 'object') continue;
        const id = typeof row.id === 'string' && row.id.length > 0 ? row.id
          : typeof row.childId === 'string' && row.childId.length > 0 ? row.childId
            : null;
        if (id !== null && ids.includes(id) !== true) ids.push(id);
      }
      return ids;
    }

    /** 把多份 token 合计逐字段相加（缺失或非法值按 0）。 */
    function sumTotals(list) {
      const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
      const out = {};
      for (const key of keys) {
        let sum = 0;
        for (const item of list) {
          const value = item === null || item === undefined ? undefined : item[key];
          if (typeof value === 'number' && Number.isFinite(value)) sum += value;
        }
        out[key] = sum;
      }
      return out;
    }

    /** 读一个会话的 token 合计与它的投影值（主会话与子智能体共用这一步）。 */
    async function readTotalsOf(sessions, sessionId) {
      const payload = unwrap(await sessions.projections({ sessionId }));
      if (payload !== null && typeof payload === 'object' && payload.failed === true) {
        return { ok: false, reason: remoteFailureReason(payload.reason) };
      }
      // 失败分支也要把 values 带出去：`modelSelection` 与 token 用量是两个**独立**的投影，
      // 一个没落地不代表另一个没有。少了这一步，「用量读不到」会顺带把
      // 「本会话是不是 WorkBuddy 的模型」也一起判成未知。
      const totals = extractTotals(payload);
      if (totals === null) return { ok: false, reason: '投影里没有 token 用量' + describeShape(payload), values: valuesOf(payload) };
      return { ok: true, totals, values: valuesOf(payload) };
    }

    /**
     * 读「本对话」的用量 = 主会话 + 它的**全部子智能体**。
     *
     * 子智能体跑在自己的会话里，烧掉的 token 记在各自的 `tokenUsage` 投影上，父会话那份合计
     * **不含**它们（官方会话列表也正是靠父会话的 `subagentCatalog` 把它们挂成
     * `origin: 'subagent'` 的独立条目）。所以这里按 catalog 逐个取回再加总，并把两边分开留着，
     * 让面板能拆开显示。
     *
     * `projections()` 读的是客户端本地的投影存储，所以 1 + N 次调用不产生 N 次网络往返。
     *
     * 「本会话选的是哪个模型」也在这**同一次返回**里取（`selection`）：`modelSelection`
     * 与 `tokenUsage` 同属一份 `values`，为它再调一次 `projections()` 纯属浪费，
     * 而 WorkBuddy 积分那两枚胶囊恰好两样都要。
     *
     * **每个子会话的模型也一起取**（`subs[].model`）：WorkBuddy 消耗按模型倍率折算，
     * 而子智能体完全可以跑在另一个模型上——甚至是 DeepSeek 官方模型（那根本不花
     * WorkBuddy 积分）。把全部 token 乘上主会话的倍率，会把「别的模型的花销」
     * 错算成「主会话模型的花销」，倍率差几倍就是差几倍。所以子会话的 token 与模型
     * 必须分开带着走，由渲染层逐个按**各自**的倍率折算。
     */
    async function readUsage(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { ok: false, reason: '还没有选中的会话' };
      }
      const sessions = serviceOf(ctx, 'remote.session');
      if (sessions === void 0 || typeof sessions.projections !== 'function') {
        return { ok: false, reason: '会话服务不可用（remote.session.projections 缺失）' };
      }
      try {
        const main = await readTotalsOf(sessions, sessionId);
        // 先取选择：主会话没读到 token 用量时，这两条信息仍然有用（尤其「这枚胶囊该不该出现」）。
        const selection = main.values === null || main.values === void 0 ? null : selectionOf(main.values);
        if (main.ok !== true) return { ...main, selection };

        const childIds = main.values === null ? [] : extractSubagentIds(main.values);
        const subTotals = [];
        const failures = [];
        const subs = [];
        for (const childId of childIds) {
          try {
            const child = await readTotalsOf(sessions, childId);
            if (child.ok === true) {
              subTotals.push(child.totals);
              // 子会话自己的模型：它有独立的 `modelSelection` 投影（per-session），
              // 没读到时是 null——「不知道跑在哪个模型上」不能当成「和主会话同一个」。
              subs.push({ id: childId, totals: child.totals, selection: child.values === null || child.values === void 0 ? null : selectionOf(child.values) });
            } else failures.push(childId + '：' + child.reason);
          } catch (error) {
            failures.push(childId + '：' + (error instanceof Error ? error.message : String(error)));
          }
        }

        return {
          ok: true,
          totals: sumTotals([main.totals, ...subTotals]),
          main: main.totals,
          sub: sumTotals(subTotals),
          subCount: childIds.length,
          subRead: subTotals.length,
          failures,
          selection,
          subs,
        };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }

    /**
     * 走 host 半的只读路由，拿「每一笔 token 花在什么时刻、什么模型上」的分桶。
     *
     * 这是**精确计价**的数据来源：投影只有累计总量，没有时间线；而 host 半可以回放
     * `session.v4.jsonl.zstd`（每个事件都带 epoch 毫秒），把用量按
     * `(provider, model, 峰/闲)` 聚成桶交给这里。于是 12:00 那一刻金额不再凭空砍半。
     *
     * **失败必须是可降级的**：host 没起、路由没注册、版本不匹配，都只让调用方退回
     * 投影估算——一枚能用的估算读数远好过一枚消失的胶囊。
     *
     * `sessionId` 与全部子会话 id 一起发过去：子智能体跑在自己的会话里，它们的用量在
     * 各自的日志中，分开读、分开算，最后在这里按桶合并。
     *
     * @param sessionIds 主会话 + 子会话 id 列表。
     * @returns `{ ok: true, buckets, missing, sessions }` 或 `{ ok: false, reason }`。
     */
    async function readExactUsage(sessionIds) {
      if (typeof fetch !== 'function') return { ok: false, reason: '当前环境没有 fetch' };
      const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string' && id.length > 0) : [];
      if (ids.length === 0) return { ok: false, reason: '没有可统计的会话' };
      try {
        const url = EXACT_USAGE_PATH + '?sessionId=' + encodeURIComponent(ids.join(','));
        const response = await fetch(url, {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        });
        if (!response.ok) return { ok: false, reason: 'HTTP ' + String(response.status) };
        const doc = await response.json();
        if (doc === null || typeof doc !== 'object') return { ok: false, reason: '路由返回了空文档' };
        if (doc.ok !== true) {
          return { ok: false, reason: typeof doc.reason === 'string' ? doc.reason : 'host 半拒绝请求' };
        }
        const sessions = Array.isArray(doc.sessions) ? doc.sessions : [];
        if (sessions.length === 0) {
          return { ok: false, reason: '没有找到可读的会话日志', missing: Array.isArray(doc.missing) ? doc.missing : [] };
        }
        const buckets = [];
        for (const session of sessions) {
          if (session === null || typeof session !== 'object') continue;
          for (const bucket of Array.isArray(session.buckets) ? session.buckets : []) {
            if (bucket !== null && typeof bucket === 'object') buckets.push(bucket);
          }
        }
        return {
          ok: true,
          buckets,
          sessions,
          missing: Array.isArray(doc.missing) ? doc.missing : [],
        };
      } catch (error) {
        // 路由不存在时 SPA 会把请求回退成 HTML，`json()` 抛 SyntaxError——照实说。
        return { ok: false, reason: describeError(error) };
      }
    }


    /**
     * 从 `modelSelection` 投影里取出本会话当前指向的 provider 与 model id。
     *
     * 判定规则与 WorkBuddy 自己的输入框读数一致：**`next` 优先于 `lastUsed`**——
     * 一个已经选中但还没发出去的模型，仍然是输入框正在显示、下一次请求将要使用的那个。
     *
     * 为什么要读投影而不是自己记：投影就是模型选择器写的那份，读它才不可能与
     * 实际生效的模型不一致。本包已经在 `readUsage()` 里调 `projections()` 了，
     * 所以这里是**同一次返回里顺手取**，不额外发一次 Remote 调用。
     *
     * **`model` 与 `provider` 都是已核实的字段**：宿主投影定义
     * （`@deepseek-ai/dsh-api-session-controller/lib/types/model-selection-projection.js`）里
     * `modelSelectionSchema = { provider, model, reasoningEffort? }`，`lastUsed` 与 `next`
     * 都是它的 nullable；同文件的 `wire.view` 是 `next: state.pending ?? state.lastUsed`。
     * 所以宿主给过来的 `next` **已经**合并过 `lastUsed`，一个非空 `next` 必然带 `model`。
     * **`provider` 缺失则整体作废**（连「是不是 WorkBuddy 的模型」都判不了，不该猜）。
     *
     * 下面那层 `lastUsed.model` 回退因此在宿主语义下**走不到**，属于冗余。保留它是**防御**：
     * 投影的合并逻辑一旦搬家、或读到的是持久化缓存里未合并的形态，这层仍然是对的。
     *
     * 那条回退有个前提：退回的那个 model 必须与已确定的 provider **同源**。否则
     * `next` 指向 workbuddy 而 `lastUsed` 停在另一个 provider 上时，会拿一个
     * 属于别家的 model id 去 WorkBuddy 的倍率表里查——即使碰巧同名，那也是另一个模型。
     */
    function selectionOf(values) {
      if (values === null || typeof values !== 'object') return null;
      const projection = values.modelSelection;
      if (projection === null || typeof projection !== 'object') return null;
      const next = projection.next !== null && typeof projection.next === 'object' ? projection.next : null;
      const lastUsed = projection.lastUsed !== null && typeof projection.lastUsed === 'object' ? projection.lastUsed : null;
      const candidate = next ?? lastUsed;
      if (candidate === null) return null;
      const provider = typeof candidate.provider === 'string' && candidate.provider.length > 0
        ? candidate.provider
        : null;
      if (provider === null) return null;
      const textOf = (node) => (node !== null && typeof node.model === 'string' && node.model.length > 0 ? node.model : null);
      // `next` 优先；只在 `next` 没给 model、且它指的还是同一个 provider 时才回退，
      // 免得把上一个 provider 的 model id 拿来算这个 provider 的价。
      let model = textOf(next);
      if (model === null && lastUsed !== null && lastUsed.provider === provider) model = textOf(lastUsed);
      return { provider, model };
    }

    /**
     * 本会话选中的模型属于 WorkBuddy 时，返回要读的区域；否则 `null`。
     *
     * 一个函数同时回答「要不要渲染」和「读哪一边」：拆成两处写，两条规则迟早会漂移
     * （WorkBuddy 自己的 Gate 也是这么合的，`composerCreditsRegionOf`）。
     */
    function workBuddyRegionOf(selection) {
      if (selection === null) return null;
      const region = WORKBUDDY_PROVIDERS[selection.provider];
      return region === void 0 ? null : region;
    }

    /**
     * 读 WorkBuddy 的用量文档（余额 + 模型倍率表，同一个文档里都在）。
     *
     * 这是本插件与另一个插件之间**唯一**的耦合点：一条 GET、只读、失败可降级。
     * 三条降级路径都必须给得出原因，因为「这枚胶囊为什么不见了」对使用者是有用信息：
     *   * 插件没装 / 没启用 → 路由 404，浏览器还会在控制台留一条红字；
     *   * 未登录 → `status: 'signed-out'`，文档里**没有** `credits` 字段；
     *   * 积分读失败 → 文档还在，`creditsError` 带了上游的原话。
     *
     * 判定顺序按这三个字段的真实语义排（不是按名字猜）：
     * `status === 'error'` → 整份文档失败；`signed-in` 但只有 `creditsError` → 余额失败
     * 而倍率表仍然可用（消耗那枚照常算）；`signed-out` → 未登录。
     */
    async function readWorkBuddy(region) {
      if (typeof fetch !== 'function') {
        return { ok: false, reason: '当前环境没有 fetch' };
      }
      try {
        const response = await fetch(WORKBUDDY_USAGE_PATH + '?region=' + region, {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        });
        // 不能静默吞掉：404 与 500 的处理不一样（没装 vs 装了但坏了），
        // 而这条原因会原样出现在面板里。`HTTP <状态码>` 是官方消费者同款写法。
        if (!response.ok) return { ok: false, reason: 'HTTP ' + String(response.status) };
        const usage = await response.json();
        if (usage === null || typeof usage !== 'object') {
          return { ok: false, reason: '路由返回了空文档' };
        }
        if (usage.status === 'error') {
          return { ok: false, reason: typeof usage.message === 'string' ? usage.message : 'WorkBuddy 插件报错' };
        }
        if (usage.status !== 'signed-in') {
          return { ok: false, reason: '未登录 WorkBuddy' };
        }
        // 倍率表先单独留下：即使余额失败，消耗那枚仍然算得出来。
        const multipliers = new Map();
        for (const model of Array.isArray(usage.models) ? usage.models : []) {
          if (model === null || typeof model !== 'object') continue;
          if (typeof model.id !== 'string' || model.id.length === 0) continue;
          // 上游「没给倍率」不等于免费（`undefined` 与 0 是两件事），所以只收有限数值。
          // 这条与 WorkBuddy 账号池里那条判据同源：把 undefined 当 0 会把收费模型算成免费。
          // 负数同样按「无效」处理：倍率表是人工维护的正档位，一旦混进 -1 就会把消耗算成负数，
          // 显示一个负的「花了多少」比不显示更糟。挡在入表这一层，下游不必再判一次。
          if (typeof model.creditMultiplier !== 'number' || !Number.isFinite(model.creditMultiplier) || model.creditMultiplier < 0) continue;
          multipliers.set(model.id, model.creditMultiplier);
        }
        if (usage.creditsError !== void 0) {
          return { ok: false, reason: '积分查询失败：' + describeError(usage.creditsError), multipliers };
        }
        const credits = usage.credits;
        // `credits` 缺失不是 0，是「没读到」——上游省略这个字段正是为了不让界面
        // 对账号做出「没积分了」这种错误断言。
        if (credits === null || typeof credits !== 'object' || typeof credits.total !== 'number' || !Number.isFinite(credits.total)) {
          return { ok: false, reason: '上游没有返回积分余额', multipliers };
        }
        return {
          ok: true,
          total: credits.total,
          expiringSoon: typeof credits.expiringSoon === 'number' && Number.isFinite(credits.expiringSoon) ? credits.expiringSoon : null,
          nearestExpiryMs: typeof credits.nearestExpiryMs === 'number' && Number.isFinite(credits.nearestExpiryMs) ? credits.nearestExpiryMs : null,
          accountName: typeof usage.accountName === 'string' ? usage.accountName : '',
          multipliers,
        };
      } catch (error) {
        // 走到这里通常是「路由不存在」（另一侧插件没装：请求被 SPA 回退成 HTML，
        // `response.json()` 抛 SyntaxError）或网络层失败。原因照实说，别折成「不可用」。
        return { ok: false, reason: describeError(error) };
      }
    }

    /**
     * 一次账本读取要核对哪些会话：本会话 + 它的全部子会话。
     *
     * 子智能体的扣减记在**它们自己**的 sessionId 上（与 token 用量同一个道理），只拿主会话
     * 去对账会漏掉子智能体花掉的那部分——而账本存在的意义恰恰是「这一轮到底花了多少」。
     * 子会话列表来自用量读取（`usage.subs[].id`），不是本函数自己去挖投影：那份结果本来
     * 就在手里，再调一次 `projections()` 只是重复读同一份东西。
     *
     * 列表里混进**不是** WorkBuddy 模型的子会话是安全的：账本只记真的走过 WorkBuddy 的
     * 会话，别家的会话在 `sessions[]` 里根本没有条目，核对时自然不会被算进来。反过来，
     * 在这里预先筛 provider 则需要倍率表、还得判区域，筛错的代价是**少算**——比多查一个 id 贵得多。
     */
    function consumptionIdsOf(sessionId, usageResult) {
      const ids = [];
      if (typeof sessionId === 'string' && sessionId.length > 0) ids.push(sessionId);
      const subs = usageResult !== null && typeof usageResult === 'object' && Array.isArray(usageResult.subs)
        ? usageResult.subs
        : [];
      for (const sub of subs) {
        if (sub !== null && typeof sub === 'object' && typeof sub.id === 'string' && sub.id.length > 0
          && ids.includes(sub.id) !== true) ids.push(sub.id);
      }
      return ids;
    }

    /**
     * 消耗账本的求和结果按上位机的精度（6 位小数）收口。
     *
     * 上位机逐行取整后才把数字发过来，这里再加一次是防**浮点噪声**而不是改精度：
     * `0.72 + 0.72 + 0.72` 在 IEEE double 里是 `2.1599999999999997`，直接印出来像是账算错了。
     * 6 位与 `dsh-connect-workbuddy` 的 `WORKBUDDY_CREDIT_DECIMALS` 同值——那是这份文档
     * 的既有约定，抄它的数不抄它的精度，两边就会在最末一位上对不上。
     */
    function roundConsumption(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      return Math.round(value * 1e6) / 1e6;
    }

    /**
     * 从整份区域账本里挑出**本会话（连同子会话）**的那几行并求和。
     *
     * 匹配放在渲染层而不是读取层，是因为请求本身是**按区域**的：一次 GET 拿回这个 region
     * 全部会话的账，换会话不需要重读（与余额那条「同区域换会话不重读」是同一条理由）。
     * 于是「只统计本会话」变成一次纯计算的过滤，每轮渲染都拿最新的 id 重算一遍。
     *
     * **`matched === 0` 与 `credits === 0` 是两件不同的事**，这里用 `matched` 把前者显式
     * 标出来：
     *   * `matched === 0`：账本里压根没有这些会话 → **不知道**，渲染层必须退回估算并把
     *     原因写清，绝不能印成 `0.00`（那是在宣称「这一轮一分没花」，而账本什么都没说）；
     *   * `matched > 0 && credits === 0`：上游记了这笔、真的扣了 0（免费模型）→ 就该印 `0.00`。
     * 把两者混成一个数字，是这个读数最容易犯、也最难被发现的错。
     */
    function sumConsumptionOf(consumption, ids) {
      if (consumption === null || typeof consumption !== 'object' || consumption.ok !== true) return null;
      if (!Array.isArray(ids) || ids.length === 0) return null;
      const wanted = new Set(ids);
      const rows = [];
      let credits = 0;
      let calls = 0;
      /**
       * 本会话最近一次被计费的时刻（取各行里最大的那个）。0 表示所有行都不知道，
       * 渲染层据此不显示这一行——「不知道」不能折成任何具体时间。
       */
      let lastChargedAtMs = 0;
      /**
       * 按模型汇总本会话的消耗。**跨会话合并**是刻意的：一个对话换了模型之后，
       * 主会话与子会话可能分别跑在同一个模型上，面板要回答的是「这个模型一共花了多少」，
       * 而不是「哪一行花了多少」。顺序沿用账本给的（credits 降序、同额按 id），
       * 这里只做累加与再排序，保证两轮渲染之间不会无端改序。
       */
      const byModel = new Map();
      for (const row of consumption.sessions) {
        if (row === null || typeof row !== 'object' || wanted.has(row.sessionId) !== true) continue;
        rows.push({ sessionId: row.sessionId, main: row.sessionId === ids[0], credits: row.credits, calls: row.calls });
        credits += row.credits;
        calls += row.calls;
        if (typeof row.lastChargedAtMs === 'number' && Number.isFinite(row.lastChargedAtMs)
          && row.lastChargedAtMs > lastChargedAtMs) {
          lastChargedAtMs = row.lastChargedAtMs;
        }
        if (Array.isArray(row.models)) {
          for (const entry of row.models) {
            if (entry === null || typeof entry !== 'object') continue;
            if (typeof entry.model !== 'string' || entry.model.length === 0) continue;
            if (typeof entry.credits !== 'number' || !Number.isFinite(entry.credits)) continue;
            const found = byModel.get(entry.model);
            const calls_ = typeof entry.calls === 'number' && Number.isFinite(entry.calls) ? entry.calls : 0;
            if (found === void 0) byModel.set(entry.model, { model: entry.model, credits: entry.credits, calls: calls_ });
            else {
              found.credits += entry.credits;
              found.calls += calls_;
            }
          }
        }
      }
      return {
        matched: rows.length,
        credits: roundConsumption(credits),
        calls,
        rows,
        asOfMs: consumption.asOfMs,
        regionTotal: consumption.total,
        // 本 region 的账本里一共有几行：面板拿它区分「这个账号没有别的会话」与
        // 「本会话还没被记进去」，两种情况下「本会话没有条目」的含义完全不同。
        regionSessions: consumption.sessions.length,
        lastChargedAtMs,
        // 一条模型记录都没有时这里给空数组，而**不是** `undefined`：渲染层要区分
        // 「账本没给拆分」与「拆分是空的」，用长度判断比用 `void 0` 更不容易漏。
        models: [...byModel.values()]
          .map(entry => ({ ...entry, credits: roundConsumption(entry.credits) }))
          .sort((left, right) => right.credits === left.credits
            ? left.model < right.model ? -1 : left.model > right.model ? 1 : 0
            : right.credits - left.credits),
      };
    }

    /**
     * 读 WorkBuddy 的**消耗账本**：上游自己记的「每一笔扣了多少积分」。
     *
     * 这是与 `creditSpendOf` **同一个问题的第二个答案**，也是它存在的理由：估算按
     * token × 倍率 ÷ 基准折算，账本按上游真实的扣减累计。两者的差别在别人同时花同一个
     * 账号时会立刻显形——余额掉了但本会话没花，估算永远看不出来，账本看得出来。
     *
     * 请求是**按区域**的（契约里只有 `region` 一个查询参数），一次 GET 拿回这个 region
     * 全部会话的账，由 `sumConsumptionOf` 在渲染层挑出本会话那几行。
     *
     * 契约与 `readWorkBuddy` 有三处**不同**，照抄 usage 的判据会把它判死：
     *   1. **没有 `ok` 字段**——200 的文档本身就是答案，判据只能是「HTTP 2xx + 形状对」；
     *   2. 账本没接入时回 **503**（`reason: 'consumption-unavailable'`），不是空数组：
     *      「这里没量过」与「量过是 0」是两件事；
     *   3. 老版本宿主根本没有这条路由，回 **404**——那正是「退回估算」的主路径。
     *
     * 每条降级路径都必须给得出原因，因为「这一枚为什么带 ≈」对使用者是有用信息：
     * 是上游没记账、还是宿主没装、还是网络断了，三种处置完全不同。
     */
    async function readWorkBuddyConsumption(region) {
      if (typeof fetch !== 'function') {
        return { ok: false, reason: '当前环境没有 fetch' };
      }
      try {
        const response = await fetch(WORKBUDDY_CONSUMPTION_PATH + '?region=' + region, {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        });
        // 不能静默吞掉：404（没装/没启用）与 503（装了但账本没接入）处理不一样，
        // 而这条原因会原样出现在面板里。
        if (!response.ok) return { ok: false, reason: 'HTTP ' + String(response.status) };
        let doc;
        try {
          doc = await response.json();
        } catch (error) {
          // 路由不存在时 SPA 把请求回退成 HTML，`json()` 抛 SyntaxError——照实说。
          return { ok: false, reason: describeError(error) };
        }
        if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
          return { ok: false, reason: '路由返回了空文档' };
        }
        // 形状判据：`asOfMs` / `sessions` / `total` 缺一不可。缺了就说「形状不符」，
        // **绝不**当成「消耗为 0」——那会把一次读坏了的请求印成「你没花钱」。
        // 注意这里没有 `ok` 字段可判：那是 usage 路由的约定，照抄会把它判成永远失败。
        if (typeof doc.asOfMs !== 'number' || !Number.isFinite(doc.asOfMs)
          || !Array.isArray(doc.sessions)
          || typeof doc.total !== 'number' || !Number.isFinite(doc.total)) {
          return { ok: false, reason: '消耗账本文档形状不符（缺 asOfMs / sessions / total）' };
        }
        const sessions = [];
        for (const row of doc.sessions) {
          if (row === null || typeof row !== 'object') continue;
          if (typeof row.sessionId !== 'string' || row.sessionId.length === 0) continue;
          // 单行的 credits 不合法时**跳过这一行**而不是按 0 计入：账本里混进一行坏数据，
          // 说明这份快照不可信；按 0 计入会静默少算，比不显示更糟。
          if (typeof row.credits !== 'number' || !Number.isFinite(row.credits)) continue;
          /**
           * 末次记账时刻。`0` 是「不知道」，**不是** 1970 年——老版本宿主不说这个字段，
           * 折成 0 之后渲染层据此不显示这一行，而不是印一个荒唐的时间。
           * 负数同理按未知处理：那只能来自时钟回拨或坏数据，两种都不该被当成事实。
           */
          const lastChargedAtMs = typeof row.lastChargedAtMs === 'number'
            && Number.isFinite(row.lastChargedAtMs) && row.lastChargedAtMs > 0
            ? row.lastChargedAtMs
            : 0;
          /**
           * 按模型的拆分。**缺失**（老版本宿主、或这一行所有扣减都没带 model id）与
           * **空数组**是两件事，所以这里只在真有条目时附加字段：渲染层据此决定
           * 「不显示这一组」而不是「显示一组空数据」。
           * 单条坏数据同样跳过而不是按 0 计入，理由与上面那一行一致。
           */
          let models;
          if (Array.isArray(row.models)) {
            const kept = [];
            for (const entry of row.models) {
              if (entry === null || typeof entry !== 'object') continue;
              if (typeof entry.model !== 'string' || entry.model.length === 0) continue;
              if (typeof entry.credits !== 'number' || !Number.isFinite(entry.credits)) continue;
              kept.push({
                model: entry.model,
                credits: entry.credits,
                calls: typeof entry.calls === 'number' && Number.isFinite(entry.calls) ? entry.calls : 0,
              });
            }
            if (kept.length > 0) models = kept;
          }
          sessions.push({
            sessionId: row.sessionId,
            credits: row.credits,
            calls: typeof row.calls === 'number' && Number.isFinite(row.calls) ? row.calls : 0,
            lastChargedAtMs,
            ...models === void 0 ? {} : { models },
          });
        }
        return { ok: true, asOfMs: doc.asOfMs, total: doc.total, sessions };
      } catch (error) {
        // 网络层失败（对方进程退出 / DNS / 断网）与上面那些 HTTP 分支分开：这条原因
        // 会被 `wbShortReason` 认成「网络不可用」，是用户唯一能自己动手排查的一类。
        return { ok: false, reason: describeError(error) };
      }
    }

    /**
     * 这条失败原因是不是「路由根本不在」。
     *
     * 判据与本文件 `wbShortReason` 的第一条**同一套**：404 与 JSON 解析失败几乎总是
     * 同一个原因——路由不在，请求被回退成了 HTML/SPA 页面。两个调用点各写一遍字符串
     * 比对迟早会漂移，所以提成函数；但**不改** `wbShortReason` 本身，那条是胶囊文案的
     * 判据（还要认「未登录」「没有 fetch」等），混进来会把短原因压错。
     */
    function wbRouteLooksAbsent(reason) {
      const text = typeof reason === 'string' ? reason : '';
      return text.includes('HTTP 404') || text.includes('JSON') || text.includes('Unexpected token');
    }

    /**
     * 按 model id 取倍率并换算出本会话的积分消耗。
     *
     * 三个前提缺一不可，缺任何一条就返回 `null`（**不显示，而不是显示 0**）：
     *   1. 知道本会话用的是哪个 model id（`modelSelection` 里那个）；
     *   2. 倍率表里有这个 id；
     *   3. 手里有 token 用量。
     *
     * 为什么按 model id 而不是 provider 匹配：一个 provider 底下挂着二十来个模型，
     * 倍率从 x0.00 到 x6.67 都有——按 provider 取一个倍率，等于把免费模型和
     * 最贵模型算成同一个价。
     *
     * **倍率缺失绝不等于免费**（上游不声明倍率 ≠ 0 倍率）：`undefined` 在这里走的是
     * 「返回 null、不显示消耗」，而严格 `=== 0` 才算出 0——那才是「这个模型确实免费」。
     * 把两者混起来会让收费模型的消耗显示成 0，等于报了一个不存在的便宜。
     */
    function creditSpendOf(totals, model, multipliers) {
      if (model === null || multipliers === void 0 || multipliers === null) return null;
      const multiplier = multipliers.get(model);
      if (multiplier === void 0) return null;
      const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
      // 四类 token 全算进去：缓存命中的输入同样是花掉的 token。上游是否给缓存折扣
      // 无法验证，所以按同一基准统一折算（已知偏差，方向偏高于真实）。
      const tokens = amount(totals.uncachedInputTokens) + amount(totals.cacheWriteTokens)
        + amount(totals.cacheReadTokens) + amount(totals.outputTokens);
      if (tokens <= 0) return null;
      const credits = (tokens * multiplier) / WORKBUDDY_TOKENS_PER_CREDIT;
      return { credits, tokens, multiplier };
    }

    /** 按官网口径把 token 用量换算成金额（元）。 */
    function costOf(totals, peak) {
      const price = PRICING[PRICING_MODEL] ?? PRICING['deepseek-flash'];
      const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
      const cacheHit = amount(totals.cacheReadTokens);
      // 官网只有「命中 / 未命中」两档，缓存写入并入未命中价（保守）。
      const cacheMiss = amount(totals.uncachedInputTokens) + amount(totals.cacheWriteTokens);
      const output = amount(totals.outputTokens);
      const rate = (entry) => (peak ? entry.peak : entry.offPeak);
      const cost = (cacheHit / 1e6) * rate(price.cacheHit)
        + (cacheMiss / 1e6) * rate(price.cacheMiss)
        + (output / 1e6) * rate(price.output);
      return { cost, cacheHit, cacheMiss, output, tokens: cacheHit + cacheMiss + output };
    }

    /**
     * 这个 provider 走的是不是 DeepSeek 官方直连（花人民币）。
     *
     * WorkBuddy 那几个路由（`workbuddy` / `workbuddy-global`）的 token 扣的是**积分**，
     * 不是人民币——把它们按官网单价折算成钱，等于把两套账混成一个数字。
     * 所以精确计价时**只统计官方直连的桶**，其余单独记账在别处。
     */
    function isDeepSeekProvider(provider) {
      if (typeof provider !== 'string' || provider.length === 0) return false;
      return provider === 'deepseek-account' || provider === 'deepseek';
    }

    /**
     * 按**每一桶自己的时段与模型**精确计价。
     *
     * 这是方案 A 的核心：host 半回放会话日志，把逐笔用量按 `(provider, model, 峰/闲)`
     * 聚成桶，这里对每一桶各乘各的价再求和——不再拿「现在是什么时段」去乘全部累计量，
     * 所以金额不会在 12:00 那一刻凭空砍半。
     *
     * 三种桶的去向必须分开：
     *   * 官方直连（`deepseek-account`）→ 算人民币；
     *   * WorkBuddy 路由 → **不算人民币**（扣的是积分，由另一对胶囊显示）；
     *   * 认不出路由（`provider`/`model` 为 null）→ 按 flash 价**计入**但在面板里单列成
     *     「未知路由」，宁可高估一点也要让人看见有这笔账，而不是静默丢掉。
     *
     * @param buckets host 半返回的分桶数组。
     * @returns `{ cost, tokens, cacheHit, cacheMiss, output, priced, unpriced, unknown }`；
     *   `unpriced` 是「没算进人民币」的桶（WorkBuddy），`unknown` 是路由未知的桶。
     */
    function costOfBuckets(buckets) {
      const amount = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
      const out = {
        cost: 0, tokens: 0, cacheHit: 0, cacheMiss: 0, output: 0,
        rows: [], unpriced: [], unknown: [],
      };
      if (!Array.isArray(buckets)) return out;
      for (const bucket of buckets) {
        if (bucket === null || typeof bucket !== 'object') continue;
        const totals = bucket.totals;
        if (totals === null || typeof totals !== 'object') continue;
        const cacheHit = amount(totals.cacheReadTokens);
        const cacheMiss = amount(totals.uncachedInputTokens) + amount(totals.cacheWriteTokens);
        const output = amount(totals.outputTokens);
        const tokens = cacheHit + cacheMiss + output;
        if (tokens <= 0) continue;

        const provider = typeof bucket.provider === 'string' ? bucket.provider : null;
        const model = typeof bucket.model === 'string' ? bucket.model : null;
        const peak = bucket.peak === true;
        const item = {
          provider, model, peak,
          cacheHit, cacheMiss, output, tokens,
          peakKnown: bucket.peak === true || bucket.peak === false,
          count: typeof bucket.count === 'number' ? bucket.count : 0,
        };

        if (isDeepSeekProvider(provider)) {
          // 模型 id 决定单价档：`deepseek-v4-pro` 与 flash 差三倍多，认错就错三倍。
          const table = PRICING[model] === undefined ? PRICING[PRICING_MODEL] ?? PRICING['deepseek-flash'] : PRICING[model];
          const rate = (entry) => (peak ? entry.peak : entry.offPeak);
          item.cost = (cacheHit / 1e6) * rate(table.cacheHit)
            + (cacheMiss / 1e6) * rate(table.cacheMiss)
            + (output / 1e6) * rate(table.output);
          item.priceLabel = table.label;
          item.estimated = false;
          out.cost += item.cost;
          out.tokens += tokens;
          out.cacheHit += cacheHit;
          out.cacheMiss += cacheMiss;
          out.output += output;
          out.rows.push(item);
          continue;
        }

        const isWorkBuddy = typeof provider === 'string' && provider.startsWith('workbuddy');
        if (isWorkBuddy) {
          // 扣积分，不进人民币账；但仍留在 `unpriced` 里让面板说清楚「这些没算钱」。
          item.cost = null;
          out.unpriced.push(item);
          continue;
        }

        // 路由未知：按 flash 价估，并标记为未知——绝不静默丢弃这笔用量。
        const table = PRICING[PRICING_MODEL] ?? PRICING['deepseek-flash'];
        const rate = (entry) => (peak ? entry.peak : entry.offPeak);
        item.cost = (cacheHit / 1e6) * rate(table.cacheHit)
          + (cacheMiss / 1e6) * rate(table.cacheMiss)
          + (output / 1e6) * rate(table.output);
        item.priceLabel = table.label;
        item.estimated = true;
        out.cost += item.cost;
        out.tokens += tokens;
        out.cacheHit += cacheHit;
        out.cacheMiss += cacheMiss;
        out.output += output;
        out.unknown.push(item);
        out.rows.push(item);
      }
      return out;
    }

    /** 金额格式化：消耗用三位小数，余额两位。 */
    function money(value, digits) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      return value.toFixed(digits);
    }

    /** 大数字缩写：面板里显示 token 量用（13.9M / 145.3K）。 */
    function compact(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0';
      if (value >= 1e6) return (value / 1e6).toFixed(1) + 'M';
      if (value >= 1e3) return (value / 1e3).toFixed(1) + 'K';
      return String(Math.round(value));
    }

    /**
     * 把失败原因压成一个能塞进胶囊的短词。
     *
     * 官方那排读数在没有数据时是**整枚不渲染**的，但「余额为什么不见了」对使用者是有用信息，
     * 所以这里退一步：短原因写在胶囊上，完整原因放在点开的面板里，两者都不藏着。
     */
    function shortReason(reason) {
      const text = typeof reason === 'string' ? reason : '';
      if (text.includes('未登录') || text.includes('失效')) return '未登录';
      if (text.includes('没有选中')) return '无会话';
      if (text.includes('没有 token 用量')) return '无用量';
      // 「Remote 调用失败：…」要落到「查询失败」而不是笼统的「不可用」，否则又一次把
      // 真实故障抹平成「没这个服务」。注意这一条必须排在 '不可用' 之前。
      if (text.includes('Remote 调用失败') || text.includes('失败')) return '查询失败';
      if (text.includes('不可用') || text.includes('缺失')) return '不可用';
      return '不可用';
    }

    /** 货币符号。 */
    function symbolOf(currency) {
      return currency === 'USD' ? '$' : '¥';
    }

    /**
     * 真实积分余额的写法：向下取整 + 千分位。
     *
     * 取整方向不是随手选的：余额是「你有多少、就能花多少」的量，四舍五入会把
     * `12,345.61` 印成 `12,346`，告诉你有一分并不存在的积分；0.61 进位成 1 也是同一个错。
     * 所以只截不舍。这套口径与 WorkBuddy 自己的读数（`credit-format.ts`）一致，
     * 两处并排看到同一个账号时不会差一分。
     */
    function creditBalanceText(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      return Math.floor(value).toLocaleString('en-US');
    }

    /**
     * 估算消耗的写法：两位小数，**向上**取整。
     *
     * 两位是因为上游的 credit 本身只到两位（观测值全是 0.02 / 0.72 这种），再多的位
     * 就是假精度——把一个估出来的数写成 `0.7236` 只会让人以为它准到那个程度。
     *
     * 向上取整与余额那枚**方向相反**，这不是笔误：两边不虚报的东西不一样。
     * 余额向下取整，是不虚报「你还有多少钱可花」；消耗向上取整，是不虚报
     * 「你省下了多少」——一个被低估的消耗会让人以为还能再跑很久。
     * 顺带一个副作用：`0.004` 的消耗不会印成 `0.00`（那等于说「没花钱」），
     * 而是 `0.01`。
     */
    function creditSpendText(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      // 先按账本精度削掉浮点噪声，再向上取整；乘 100 之前减掉一个极小容差，是因为
      // `2.2 * 100 === 220.00000000000003` 会被 ceil 抬成 2.21——而同一组的合计是
      // 2.50、拆开却是 2.21 + 0.30，一行自相矛盾比少一位小数糟得多。容差远小于
      // 1e-2 的一位，所以「0.004 的消耗印成 0.01」这条原有性质不受影响。
      return (Math.ceil(roundConsumption(value) * 100 - 1e-9) / 100).toFixed(2);
    }

    /** WorkBuddy 区域的中文名（面板与失败原因里用，胶囊上不占位）。 */
    function regionLabelOf(region) {
      return region === 'global' ? '国际版' : '国内版';
    }

    /**
     * 「距今多久」的粗粒度写法，只给面板的「最近记账」那一行用。
     *
     * 刻意只到分钟：面板显示的是一条记账时刻，秒级精度既无意义又会让两次刷新之间
     * 的数字不停跳动。返回的是**完整短语**（含「前」），因为「刚刚」后面不能再接
     * 「前」——把两种形态都留给调用点拼，一定会拼出「刚刚前」。
     * 负数（账本时钟比本地快）按「刚刚」处理：那点偏差不值得在一个花销面板上报警。
     */
    function elapsedTextOf(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 60_000) return '刚刚';
      const minutes = Math.floor(ms / 60_000);
      if (minutes < 60) return String(minutes) + ' 分钟前';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return String(hours) + ' 小时前';
      return String(Math.floor(hours / 24)) + ' 天前';
    }

    /**
     * WB 积分读不到时，胶囊上那句短原因。
     *
     * 与 `shortReason` 分开写，因为这里的失败是**跨插件**的，最常见的成因
     * （另一个插件没装、没启用、路由 404）在那个函数里会被压成笼统的「不可用」或
     * 「查询失败」——而「对方没装」和「对方装了但报错」对用户是两件完全不同的事。
     */
    function wbShortReason(reason) {
      const text = typeof reason === 'string' ? reason : '';
      // 404 与 JSON 解析失败几乎总是同一个原因：路由不在（插件没装/没启用），
      // 请求被回退成了 HTML/SPA 页面。这一条必须排在通用的「失败」之前。
      if (text.includes('HTTP 404') || text.includes('JSON') || text.includes('Unexpected token')) return '插件未启用';
      if (text.includes('未登录')) return '未登录';
      // 判据只认「当前环境没有 fetch」这句**本插件自己写的话**（`readWorkBuddy` 的先行分支），
      // 不能宽到 `includes('fetch')`：`TypeError: Failed to fetch` 也含这个词，那是网络断开 /
      // DNS 失败 / 对方进程退出，跟浏览器能力无关。按宽判据会把人赶去换浏览器，而不是查网络。
      if (text.includes('没有 fetch')) return '环境不支持';
      if (text.includes('积分')) return '查询失败';
      if (text.includes('倍率')) return '无倍率';
      // 走到这里还带 `fetch` 的，一定是网络层故障（`TypeError: Failed to fetch`）：断网、
      // DNS 失败、对方进程刚退出。说「网络不可用」而不是笼统的「不可用」，因为这是用户
      // 唯一能自己动手排查的一类。
      if (text.includes('fetch')) return '网络不可用';
      return '不可用';
    }

    /** 位置没变时不要产生新对象，免得每帧都触发一次重渲染。 */
    function samePos(a, b) {
      if (a === b) return true;
      if (a === null || b === null) return false;
      return a.mode === b.mode && a.left === b.left && a.top === b.top
        && a.bottom === b.bottom && a.maxHeight === b.maxHeight;
    }

    /**
     * 把浮动面板钳进视口。照官方同款实现：
     *   top 钳到 `[margin, innerHeight - height - margin]`。
     *
     * 早先只钳了 `left`，`bottom` 只有下界，面板一高（明细行多、窄窗口）顶边就是负的，
     * 被视口上沿切掉一截还不自知。这里改成三件事：
     *   1. 上方放不下就翻到下方（`top` 定位）——按钮贴近屏幕顶边时尤其重要；
     *   2. 竖直方向钳进视口，`top` 永不为负；
     *   3. 可用高度不足时给出 `maxHeight`，配合 CSS 的 `overflow-y: auto` 滚动。
     */
    function placePanel(anchor, box, viewportWidth, viewportHeight) {
      const width = Math.max(0, box.width);
      const height = Math.max(0, box.height);
      const maxLeft = viewportWidth - PANEL_MARGIN - width;
      const state = {
        mode: 'above',
        left: Math.max(PANEL_MARGIN, Math.min(anchor.left, maxLeft)),
        top: 'auto',
        bottom: Math.max(PANEL_MARGIN, viewportHeight - anchor.top + PANEL_GAP),
        maxHeight: 'none',
      };
      const spaceAbove = anchor.top - PANEL_GAP - PANEL_MARGIN;
      const spaceBelow = viewportHeight - anchor.bottom - PANEL_GAP - PANEL_MARGIN;
      if (height <= spaceAbove) return state;
      if (height <= spaceBelow) {
        // 上方放不下、下方放得下：翻到下方面板化。
        return {
          mode: 'below',
          left: state.left,
          top: Math.max(PANEL_MARGIN, anchor.bottom + PANEL_GAP),
          bottom: 'auto',
          maxHeight: 'none',
        };
      }
      // 两侧都放不下：用空间更大的一侧，并把高度钳进去（面板内部滚动）。
      const below = spaceBelow > spaceAbove;
      const available = Math.max(0, below ? spaceBelow : spaceAbove);
      state.mode = below ? 'below' : 'above';
      state.maxHeight = available > 0 ? available + 'px' : 'none';
      if (below) {
        state.top = Math.max(PANEL_MARGIN, anchor.bottom + PANEL_GAP);
        state.bottom = 'auto';
      } else {
        state.bottom = Math.max(PANEL_MARGIN, viewportHeight - anchor.top + PANEL_GAP);
      }
      return state;
    }

    /** 位置 state 转成内联样式：`above` 用 bottom 贴按钮，`below` 用 top。 */
    function panelStyleOf(pos) {
      if (pos === null) return MEASURE_STYLE;
      const style = { left: pos.left, maxHeight: pos.maxHeight };
      if (pos.mode === 'below') {
        style.top = pos.top;
        style.bottom = 'auto';
      } else {
        style.top = 'auto';
        style.bottom = pos.bottom;
      }
      if (pos.maxHeight !== 'none') style.overflowY = 'auto';
      return style;
    }

    /**
     * 一枚可点开的读数胶囊：按钮 + 挂在 `document.body` 上的浮动面板。
     *
     * 结构照抄官方 StatsPills：`<button aria-haspopup="dialog" aria-expanded>` 触发，
     * 面板 `position: fixed` 定位在按钮上方，点击外部或 Esc 关闭。
     *
     * 官方用 primitives 的 `useAnchoredPosition` 算位置——那个 hook 只对 Harness 内部包开放，
     * 拿不到（本包也不允许 require Harness 客户端包）。所以这里自己量：先按测量样式渲染一帧，
     * 拿到面板真实尺寸，再把位置钳进视口。`useLayoutEffect` 保证这一步在浏览器绘制前完成，
     * 用户看不到那一帧。
     */
    function MeterPill(props) {
      const open = props.open === true;
      const [pos, setPos] = React.useState(null);
      const rootRef = React.useRef(null);
      const panelRef = React.useRef(null);

      React.useLayoutEffect(() => {
        if (!open) {
          setPos(null);
          return void 0;
        }
        const place = () => {
          const root = rootRef.current;
          const panel = panelRef.current;
          if (root === null || panel === null) return;
          const next = placePanel(
            root.getBoundingClientRect(),
            panel.getBoundingClientRect(),
            window.innerWidth,
            window.innerHeight,
          );
          // scroll 事件是逐帧来的：位置没变就不要 setState 出个新对象，白渲染一轮。
          setPos((previous) => (samePos(previous, next) ? previous : next));
        };
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);

        // 面板内容变高（明细行变化、字体加载完）时要重算位置，否则顶边会停在旧位置被切掉。
        // 构造失败（老环境没有 ResizeObserver）就直接跳过——定位仍然由 resize/scroll 兜着。
        let observer = null;
        try {
          if (typeof ResizeObserver === 'function' && panelRef.current !== null) {
            observer = new ResizeObserver(() => place());
            observer.observe(panelRef.current);
          }
        } catch (error) {
          observer = null;
        }

        return () => {
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
          if (observer !== null) {
            observer.disconnect();
            observer = null;
          }
        };
      }, [open]);

      React.useEffect(() => {
        if (!open) return void 0;
        const onPointerDown = (event) => {
          const root = rootRef.current;
          const panel = panelRef.current;
          const target = event.target;
          if (root !== null && root.contains(target)) return;
          if (panel !== null && panel.contains(target)) return;
          props.setOpenPill(null);
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') props.setOpenPill(null);
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true);
          document.removeEventListener('keydown', onKeyDown);
        };
        // setOpenPill 是 useState 的 setter，props.id 是常量，两者都稳定。
      }, [open, props.setOpenPill, props.id]);

      const rows = [];
      props.rows.forEach((row, index) => {
        // key 用下标而不是标签：标签理论上可能重复（比如两行都叫「状态」）。
        rows.push(h('dt', { key: 'dt-' + String(index) }, row.label));
        rows.push(h('dd', { key: 'dd-' + String(index) }, row.value));
      });

      const panel = h('div', {
        ref: panelRef,
        className: 'dsd-meter-panel',
        role: 'dialog',
        'aria-label': props.panelTitle,
        style: panelStyleOf(pos),
      }, [
        h('div', { key: 'title', className: 'dsd-meter-panel-title' }, [
          h('span', { key: 'label', className: 'dsd-meter-panel-titlelabel' }, [
            h('span', { key: 'icon', style: { display: 'flex' } }, props.icon),
            props.panelTitle,
          ]),
        ]),
        h('div', { key: 'rule', className: 'dsd-meter-panel-rule', 'aria-hidden': true }),
        h('dl', { key: 'details', className: 'dsd-meter-panel-details' }, rows),
      ]);

      return h('span', { ref: rootRef, className: 'dsd-meter-anchor' }, [
        h('button', {
          key: 'trigger',
          type: 'button',
          className: 'dsd-meter-pill' + (props.tone ?? ''),
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': props.text,
          onClick: () => props.setOpenPill(open ? null : props.id),
        }, [
          // 图标包一层带 key 的 span：同一份元素还会用在面板标题里，直接塞进数组会触发
          // React 的 "each child needs a key" 警告。
          h('span', { key: 'icon', style: { display: 'flex' } }, props.icon),
          h('span', { key: 'label', className: 'dsd-meter-label' }, props.text),
        ]),
        open ? ReactDOM.createPortal(panel, document.body) : null,
      ]);
    }

    /**
     * 输入卡片下方的一组读数胶囊：余额 + 本对话消耗（+ 本会话用 WorkBuddy 模型时的
     * WB 积分两枚）。数字拿不到时退化成一句原因，而不是显示 0。
     */
    function BalanceMeter(props) {
      const sessionId = typeof props.sessionId === 'string'
        ? props.sessionId
        : (props.session !== null && props.session !== void 0 && typeof props.session.sessionId === 'string'
          ? props.session.sessionId
          : void 0);

      const [balance, setBalance] = React.useState(null);
      // 用量结果与**它属于哪个会话**一起存：切换会话时 effect 会重跑，但上一次的结果还在 state 里，
      // 于是会短暂地把上一个会话的金额显示在新会话上。渲染前用 sessionId 校验一次，不一致就当没读到。
      const [usageState, setUsageState] = React.useState(null);
      // WB 积分文档与**它属于哪个区域**一起存：本会话换到另一个区域的模型时，上一份读数
      // 属于另一个账号，绝不能继续显示（两个区域的积分互不通用）。
      // 放在 `openPill` **之后**：新 state 一律追加在末尾，不改既有槽位的相对顺序。
      const [openPill, setOpenPill] = React.useState(null);
      const [wbState, setWbState] = React.useState(null);
      // 精确分桶（host 半回放日志的结果）；null = 还没到，`ok:false` = 拿不到（退回估算）。
      const [exactState, setExactState] = React.useState(null);
      // 消耗账本（上游实测扣减）与**它属于哪个区域**一起存，理由与 `wbState` 完全相同：
      // 两个区域的积分互不通用，上一份账属于另一个账号。
      const [consumptionState, setConsumptionState] = React.useState(null);

      // 读取函数走 ref，**不进 effect 的依赖数组**：slot 的 `inject` 工厂每次渲染都会产出
      // 新的函数对象，把它放进依赖会让 effect 在每轮渲染后重跑——那等于每渲染一次就发一次
      // 余额请求，还反复重建两个定时器。
      const readBalanceRef = React.useRef(props.readBalance);
      const readUsageRef = React.useRef(props.readUsage);
      const readWorkBuddyRef = React.useRef(props.readWorkBuddy);
      const readExactUsageRef = React.useRef(props.readExactUsage);
      const readConsumptionRef = React.useRef(props.readWorkBuddyConsumption);
      readBalanceRef.current = props.readBalance;
      readUsageRef.current = props.readUsage;
      readWorkBuddyRef.current = props.readWorkBuddy;
      readExactUsageRef.current = props.readExactUsage;
      readConsumptionRef.current = props.readWorkBuddyConsumption;

      React.useEffect(() => {
        let alive = true;
        const loadUsage = () => {
          // 用 `Promise.resolve().then(...)` 而不是 `Promise.resolve(fn())`：后者在 `fn()`
          // **同步抛错**时异常会直接冲出这行、绕过下面的 `.catch`，胶囊就永远停在「读取中…」。
          Promise.resolve().then(() => readUsageRef.current(sessionId)).then((result) => {
            if (alive) setUsageState({ sessionId, result });
            // 投影读到了 → 顺手去问精确分桶。两条路互不阻塞：精确那步慢一点、
            // 甚至失败，都不该把已经拿到的估算读数挡住。
            return loadExact(result);
          }).catch((error) => {
            if (alive) setUsageState({ sessionId, result: { ok: false, reason: error instanceof Error ? error.message : String(error) } });
          });
        };
        /**
         * 精确计价：把主会话与全部子会话的 id 一起发给 host 半，拿回按
         * `(provider, model, 峰/闲)` 分好的桶。失败就保持 `exact = null`，渲染层退回估算。
         */
        const loadExact = (usageResult) => {
          const ids = [sessionId];
          if (usageResult !== null && usageResult.ok === true && Array.isArray(usageResult.subs)) {
            for (const sub of usageResult.subs) {
              if (sub !== null && typeof sub === 'object' && typeof sub.id === 'string') ids.push(sub.id);
            }
          }
          return readExactUsageRef.current(ids).then((result) => {
            if (alive) setExactState({ sessionId, result });
          }).catch((error) => {
            if (alive) setExactState({ sessionId, result: { ok: false, reason: error instanceof Error ? error.message : String(error) } });
          });
        };
        const loadBalance = () => {
          // 页面在后台时跳过：余额轮询每次都真的会打到 Platform。
          if (typeof document !== 'undefined' && document !== null && document.visibilityState === 'hidden') return;
          Promise.resolve().then(() => readBalanceRef.current()).then((result) => {
            if (alive) setBalance(result);
          }).catch((error) => {
            if (alive) setBalance({ ok: false, reason: error instanceof Error ? error.message : String(error) });
          });
        };
        // 换了会话（或首次挂载）先把用量清成「读取中」，绝不让上一个会话的数字留在屏幕上。
        setUsageState(null);
        setExactState(null);
        loadUsage();
        loadBalance();
        const usageTimer = setInterval(loadUsage, USAGE_REFRESH_MS);
        const balanceTimer = setInterval(loadBalance, BALANCE_REFRESH_MS);
        // 切回前台时余额最多已经旧了一个轮询周期（后台期间是跳过的），立刻补一次。
        const onVisibilityChange = () => {
          if (document.visibilityState !== 'hidden') loadBalance();
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
          alive = false;
          clearInterval(usageTimer);
          clearInterval(balanceTimer);
          document.removeEventListener('visibilitychange', onVisibilityChange);
        };
        // 只依赖 sessionId；读取函数见上面的 ref 说明。
      }, [sessionId]);

      // 用量结果只在 sessionId 与当前会话一致时才算数（见上面 state 的说明）。
      const usage = usageState !== null && usageState.sessionId === sessionId ? usageState.result : null;
      // 本会话选中的模型与服务区域。用量读失败时 `selection` 仍可能拿得到（两个独立投影），
      // 所以这里不把 `usage.ok` 当前提——否则一次投影失败会让这枚胶囊凭空消失。
      const selection = usage !== null && usage.ok !== void 0 && usage.selection !== void 0 ? usage.selection : null;
      const wbRegion = workBuddyRegionOf(selection);
      const wbModel = selection !== null && typeof selection.model === 'string' ? selection.model : null;
      // 主会话选中的 provider 路由 id：子会话必须与它**同 provider** 才计入 WB 消耗——
      // 子会话可能是 DeepSeek 官方模型（不花 WorkBuddy 积分），或者是另一个区域的
      // WorkBuddy 模型（积分不通用，倍率表也对不上号）。按 provider 先收窄一次。
      const wbSelectionProvider = selection !== null && typeof selection.provider === 'string' ? selection.provider : null;

      /**
       * WB 积分文档：**只在本会话确实用着 WorkBuddy 的模型时才读**。
       *
       * 三个刻意的选择：
       *
       *   1. 依赖数组是 `[wbRegion]` 而不是 `[sessionId]`——同一区域里换会话不需要重读
       *      同一份余额。切换会话只让「本对话 ≈M」按新会话的 token 重算，那一步在本地就完成了。
       *   2. 这个 effect 不跟 `sessionId` 走，所以**不能在切换会话时清空**；清空的是
       *      `wbState` 里那份**属于另一个区域**的读数（见下面渲染前的 region 校验）。
       *   3. 区域变成 null（换成别的 provider 的模型）时直接返回——不发起任何请求，
       *      也**不保留**上一次的读数，胶囊随 `wbRegion === null` 整枚不渲染。
       */
      React.useEffect(() => {
        if (wbRegion === null) return void 0;
        let alive = true;
        /**
         * 一次刷新读**两条**路由：余额/倍率（`usage`）与消耗账本（`consumption`）。
         *
         * 合成一个 effect、一个定时器，而不是各开一套，理由是两者其余的一切都相同：
         * 同一个 region、同一个刷新间隔、同一条「页面在后台就不打上游」的纪律、同一条
         * 「切区域就作废旧读数」的规则。拆成两个 effect 会让这三条规则各写两遍——两遍
         * 就是两个会漂移的地方，而漂移的表现（切区域后闪一下别人的数字）恰恰是最难发现的。
         *
         * 失败仍然**各自独立**：两个 Promise 各有各的 catch，一个读不到不影响另一个。
         */
        const load = () => {
          // 与余额同一条原则：页面在后台时不打上游。
          if (typeof document !== 'undefined' && document !== null && document.visibilityState === 'hidden') return;
          Promise.resolve().then(() => readWorkBuddyRef.current(wbRegion)).then((result) => {
            if (alive) setWbState({ region: wbRegion, result });
          }).catch((error) => {
            if (alive) setWbState({ region: wbRegion, result: { ok: false, reason: error instanceof Error ? error.message : String(error) } });
          });
          // 账本那一条：读失败只是让消耗那枚退回估算（并带 ≈），余额那枚完全不受影响。
          Promise.resolve().then(() => readConsumptionRef.current(wbRegion)).then((result) => {
            if (alive) setConsumptionState({ region: wbRegion, result });
          }).catch((error) => {
            if (alive) setConsumptionState({ region: wbRegion, result: { ok: false, reason: error instanceof Error ? error.message : String(error) } });
          });
        };
        // 切区域瞬间先把「不属于这个区域」的旧账当没读到，避免闪一下别人的数字。
        setConsumptionState((previous) => (previous !== null && previous.region === wbRegion ? previous : null));
        load();
        const timer = setInterval(load, WORKBUDDY_REFRESH_MS);
        const onVisibilityChange = () => {
          if (document.visibilityState !== 'hidden') load();
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
          alive = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisibilityChange);
        };
        // 只依赖区域：读取函数走 ref，理由同上面那个 effect。
      }, [wbRegion]);

      // 余额：充值 + 赠送（官网明确「优先扣减赠送余额」）。
      // 但**按币种分组**：同一币种才求和，不同币种分开显示——直接相加会算出「$20.00」这种
      // 把人民币和美元混在一个数字里的东西。
      const balanceOk = balance !== null && balance.ok === true;
      const groups = balanceOk ? groupWallets([balance.paid, balance.bonus]) : [];
      const hasBalance = balanceOk && groups.length > 0;
      // `ok: true` 但两个钱包都是空的（或余额字段不是数字）：这是一个明确的「没有记录」，
      // 不是「还在读」。早先这里落到 else 分支，面板永远停在「正在读取…」，胶囊则显示「不可用」。
      const balanceEmpty = balanceOk && !hasBalance;
      const balanceTotalText = formatGroups(groups, 2);

      const peakState = peakWindowState(new Date());
      const peak = peakState.peak;
      const usageOk = usage !== null && usage.ok === true;

      /**
       * 精确口径：host 半回放日志得到的按桶用量，逐桶各乘各价。
       *
       * `exact` 只在「host 那条路由真的返回了桶」时才非空；否则为 null，渲染层退回
       * 下面的投影估算。两者的差别是**分段**：估算拿「现在这个时段」乘全部累计量，
       * 精确拿「每一笔自己那个时段」乘自己那份。
       */
      const exactDoc = exactState !== null && exactState.sessionId === sessionId ? exactState.result : null;
      const exact = exactDoc !== null && exactDoc !== undefined && exactDoc.ok === true
        ? costOfBuckets(exactDoc.buckets)
        : null;
      const exactReady = exact !== null && exact.tokens > 0;
      // 估算：仅当精确口径不可用时才用它。
      const priced = usageOk ? costOf(usage.totals, peak) : null;
      // 同一次读取里拆出来的两个口径：主会话 / 子智能体。合计（胶囊上那个数字）是两者之和。
      const pricedMain = usageOk && usage.main !== undefined ? costOf(usage.main, peak) : null;
      const pricedSub = usageOk && usage.sub !== undefined ? costOf(usage.sub, peak) : null;
      const subCount = usageOk && typeof usage.subCount === 'number' ? usage.subCount : 0;
      const subRead = usageOk && typeof usage.subRead === 'number' ? usage.subRead : 0;
      // 用量金额是按 PRICING（人民币）算出来的，符号必须跟着定价表走，不能跟着账户币种走。
      const USAGE_CURRENCY = 'CNY';

      /** 最终用于显示的金额与 token 口径：精确优先，估算是兜底。 */
      const shown = exactReady
        ? { cost: exact.cost, tokens: exact.tokens, cacheHit: exact.cacheHit, cacheMiss: exact.cacheMiss, output: exact.output }
        : (priced === null ? null : priced);

      // 每个数字各自一枚胶囊：图标 + 文字，结构与规格都与官方那排读数一致。
      // 失败原因直接写进胶囊，不再做悬停提示。
      let balanceText;
      if (hasBalance) balanceText = '余额 ' + balanceTotalText;
      else if (balanceEmpty) balanceText = '余额 无记录';
      else if (balance === null) balanceText = '余额 读取中…';
      else balanceText = '余额 ' + shortReason(balance.reason);
      // 精确那枚不带 ≈（它是逐笔真算的），退到估算时带 ≈ ——两者共用一个位置，
      // 不带标记就无法区分「这一眼看到的数到底准不准」。
      const usageText = shown !== null
        ? '本对话 ' + (exactReady ? '' : '≈') + symbolOf(USAGE_CURRENCY) + money(shown.cost, 3)
        : (usage === null ? '本对话 读取中…' : '本对话 ' + shortReason(usage.reason));

      // ── WorkBuddy 积分 ────────────────────────────────────────────────────
      // 与当前区域不一致的读数一律当没读到：本会话刚换到另一个区域的模型，
      // 屏幕上那份余额属于**另一个账号**，继续显示就是报了一个别人的数字。
      const wb = wbState !== null && wbState.region === wbRegion ? wbState.result : null;
      const wbOk = wb !== null && wb.ok === true;
      // 倍率表即使余额失败也可能在（`creditsError` 时上游仍然给了 models[]），
      // 但**只在余额整体成功时才拿来算消耗**——不然「余额没读到、消耗却有个数」，
      // 会让两枚胶囊看起来一个正常一个坏了，而它们其实来自同一次请求。
      // 取舍不动，**但文案不能再从这个 `null` 反推成因**（见下面 wbSpendText / wbSpendRows）。
      // **主会话与每个子会话各自折算**：主会话用主会话选中的模型，子会话用它自己的
      // （子会话有独立的 `modelSelection` 投影）。谁的不是 WorkBuddy 模型、或谁的模型
      // 倍率未知，谁就不计入——把 DeepSeek 子会话的 token 乘上 WorkBuddy 倍率，
      // 是把别家的花销记到 WorkBuddy 头上。
      const spendMain = wbOk && usageOk ? creditSpendOf(usage.main, wbModel, wb.multipliers) : null;
      const wbSubs = usageOk && Array.isArray(usage.subs) ? usage.subs : [];
      const subSpend = wbOk && usageOk
        ? wbSubs.map((entry) => ({
            id: entry.id,
            selection: entry.selection === null || entry.selection === void 0 ? null : entry.selection,
            model: entry.selection !== null && entry.selection !== void 0 && typeof entry.selection.model === 'string'
              ? entry.selection.model
              : null,
            // 子会话自己是 WorkBuddy 模型、且倍率表里查得到，才计入消耗。
            spend: entry.selection !== null && entry.selection !== void 0
              && entry.selection.provider === wbSelectionProvider
              ? creditSpendOf(entry.totals, entry.selection.model, wb.multipliers)
              : null,
          }))
        : [];
      const spend = wbOk && usageOk
        ? (spendMain === null && subSpend.every((entry) => entry.spend === null)
          ? null
          : {
              credits: (spendMain === null ? 0 : spendMain.credits)
                + subSpend.reduce((sum, entry) => sum + (entry.spend === null ? 0 : entry.spend.credits), 0),
              tokens: (spendMain === null ? 0 : spendMain.tokens)
                + subSpend.reduce((sum, entry) => sum + (entry.spend === null ? 0 : entry.spend.tokens), 0),
              multiplier: spendMain === null ? void 0 : spendMain.multiplier,
            })
        : null;
      // 余额失败时，倍率表里究竟有没有这个模型的倍率，也要单独取出来：`spend` 被上面那条
      // 取舍压成了 null，从它身上**看不出**是「没倍率」还是「余额没读到」，而两者该说的话
      // 完全不同。面板靠这个事实讲清「倍率有，是余额读失败」，而不是反推一个成因。
      const multiplierTable = wb === null ? null : wb.multipliers;
      const knownMultiplier = multiplierTable !== null && multiplierTable !== void 0 && wbModel !== null
        && typeof multiplierTable.get === 'function'
        ? multiplierTable.get(wbModel)
        : void 0;

      /**
       * 消耗的**首选**来源：上游的消耗账本（实测扣减）。
       *
       * 它与下面的 `spend` 回答同一个问题，可信度不在一个量级：`spend` 是
       * token × 倍率 ÷ 一个**外推出来的换算基准**（见 WORKBUDDY_TOKENS_PER_CREDIT
       * 的取证说明，置信度只有「中」），而账本是上游自己对每一笔扣减的累计。所以只要
       * 账本说得上话，就轮不到估算开口——估算的存在意义只剩「账本读不到时别让这枚消失」。
       *
       * `consumptionState` 与 `wb` 一样按区域校验：切到另一个区域的模型时，上一份账属于
       * 另一个账号，继续显示就是报了一个别人的数字。
       */
      const consumptionDoc = consumptionState !== null && consumptionState.region === wbRegion
        ? consumptionState.result
        : null;
      // 只有**本会话 + 它的子会话**那几行能算进来：账本是整个 region 的，别家会话的
      // 花销与本对话无关。子会话必须带上，否则子智能体花掉的那部分会被漏掉。
      const consumptionIds = consumptionIdsOf(sessionId, usage);
      const measured = consumptionDoc !== null && consumptionDoc !== void 0 && consumptionDoc.ok === true
        ? sumConsumptionOf(consumptionDoc, consumptionIds)
        : null;
      /**
       * `matched > 0` 才算「量到了」。
       *
       * 这一条是整个改动的关键判据：账本读成功、但里面**没有**本会话的条目时，
       * 答案是「不知道」而不是「花了 0」。两者的差别不是措辞——`0.00` 是在宣称
       * 「这一轮一分没花」，而账本什么都没说（可能这对账请求还没被上游记进去，
       * 也可能是这个宿主的账本刚重启过）。所以 `matched === 0` 必须退回估算，
       * 不能印一个 0。
       */
      const measuredReady = measured !== null && measured.matched > 0;

      /**
       * 退回估算的原因。**每一环都要说清**，因为「这枚为什么带 ≈」是使用者会问的
       * 第一个问题，而这些原因指向完全不同的处置：
       *   * 路由不在 → 对方插件没装/没启用/宿主没重启到新构建，去装/重启；
       *   * 503 → 宿主装了但账本没接入，是版本问题；
       *   * 形状不符 → 契约漂移或代理改写了响应；
       *   * 账本里没有本会话 → 上游还没把这对账请求记进去，等下一轮；
       *   * 还在读 → 挂载瞬间而已。
       */
      let measuredWhy = '';
      if (measuredReady) measuredWhy = '';
      else if (consumptionDoc === null || consumptionDoc === void 0) measuredWhy = '正在读取…';
      else if (consumptionDoc.ok !== true) {
        measuredWhy = wbRouteLooksAbsent(consumptionDoc.reason)
          ? '消耗账本路由不在（对方插件没装、没启用，或宿主还是没重启的旧构建）：' + consumptionDoc.reason
          : consumptionDoc.reason;
      } else if (consumptionIds.length === 0) {
        measuredWhy = '没有可核对的会话 id（还不知道当前会话是哪个）';
      } else if (measured !== null && measured.matched === 0) {
        // 把「账本里一共有几条」写出来：0 条与「有很多条但都不是我」是完全不同的两件事，
        // 前者说明这个 region 还没记过账（刚重启？），后者说明本会话还没被记进去。
        measuredWhy = '账本里没有本会话的条目（这个 region 的账本共 ' + String(measured.regionSessions)
          + ' 条，都不属于本会话或它的子会话）——「没有记录」不等于「没花积分」，所以不显示 0';
      } else measuredWhy = '账本返回了无法核对的内容';

      /**
       * 余额那枚的文案。
       *
       * 「WB 积分」前缀里带区域的说法只放在面板里：胶囊要短，而且区域由选中模型决定，
       * 不值得每行都占四个字。数字本身是**真实值**，所以**不加 ≈**——
       * 那是消耗那枚的标记，两枚混用会让人以为余额也是算出来的。
       */
      let wbBalanceText;
      if (wbOk) wbBalanceText = 'WB 积分 ' + creditBalanceText(wb.total);
      else if (wb === null) wbBalanceText = 'WB 积分 读取中…';
      else wbBalanceText = 'WB 积分 ' + wbShortReason(wb.reason);

      /**
       * 消耗那枚的文案。四种「没有数」分别是什么原因，写清楚，别都退成一个 —
       * 尤其「倍率没匹配到」不是失败，是这个模型本来就没声明倍率。
       *
       * 余额读失败时**不能**落到「无倍率」：那是在断言「上游没给这个模型倍率」，而
       * `creditsError` 场景下倍率表恰恰是完好的（见 `knownMultiplier`）。所以那一条
       * 单独判、单独说，胶囊上用「余额未知」——只说现状，不编一个成因。
       *
       * ≈ 是硬要求：这个数是 token × 倍率 × 一个**估算基准**，与真实扣费不是同一个来源。
       *
       * **口径顺序也是硬要求**：实测（账本）优先，估算只在账本不可用时兜底，且估算
       * **必须带 ≈**。两者共用一个位置，不带标记就无法区分「眼前这个数是不是真的扣费」。
       * 实测不带 ≈——它是上游自己记的扣减，不是本插件算的。
       *
       * 但**账本不受余额影响**：账本是另一个字段、另一条路由，余额读失败时它照样可能是
       * 好的，所以实测分支排在「无用量 / 余额未知」那几条之前——否则账本读到了却被余额
       * 的失败压掉，等于让一个能用的数据源替一个坏掉的数据源背锅。
       */
      let wbSpendText;
      if (measuredReady) wbSpendText = 'WB 消耗 ' + creditSpendText(measured.credits);
      else if (!usageOk) wbSpendText = 'WB 消耗 无用量';
      else if (spend !== null) wbSpendText = 'WB 消耗 ≈' + creditSpendText(spend.credits);
      // 余额文档还没到（挂载瞬间 / 刚切区域）：跟着余额那枚一起停在「读取中」，
      // 这时候说「无倍率」同样是假话——倍率表还在路上。
      else if (wb === null) wbSpendText = 'WB 消耗 读取中…';
      else if (!wbOk) wbSpendText = 'WB 消耗 余额未知';
      else wbSpendText = 'WB 消耗 无倍率';

      // 面板明细：把原来藏在悬停提示里的口径摊开在面板里。
      const balanceRows = [];
      if (hasBalance) {
        // 一个币种时沿用原来的三行（充值 / 赠送 / 可用合计），两个币种时分币种各出一行。
        if (groups.length === 1) {
          balanceRows.push({ label: '充值余额', value: balance.paid === null ? '—' : symbolOf(balance.paid.currency) + money(balance.paid.amount, 2) });
          balanceRows.push({ label: '赠送余额', value: balance.bonus === null ? '—' : symbolOf(balance.bonus.currency) + money(balance.bonus.amount, 2) });
          balanceRows.push({ label: '可用合计', value: balanceTotalText });
        } else {
          for (const group of groups) {
            const paidPart = balance.paid !== null && balance.paid.currency === group.currency ? balance.paid.amount : null;
            const bonusPart = balance.bonus !== null && balance.bonus.currency === group.currency ? balance.bonus.amount : null;
            balanceRows.push({ label: '可用合计（' + group.currency + '）', value: formatGroups([group], 2) });
            balanceRows.push({
              label: '　充值 / 赠送',
              value: (paidPart === null ? '—' : money(paidPart, 2)) + ' / ' + (bonusPart === null ? '—' : money(bonusPart, 2)),
            });
          }
          balanceRows.push({ label: '说明', value: '币种不同，不相加' });
        }
        balanceRows.push({ label: '扣减顺序', value: '先赠送，后充值' });
      } else if (balanceEmpty) {
        balanceRows.push({ label: '状态', value: '没有记录' });
        balanceRows.push({ label: '原因', value: '账户没有余额记录' });
      } else if (balance !== null) {
        balanceRows.push({ label: '状态', value: shortReason(balance.reason) });
        balanceRows.push({ label: '原因', value: balance.reason });
      } else {
        balanceRows.push({ label: '状态', value: '正在读取…' });
      }

      const usageRows = [];
      if (shown !== null) {
        usageRows.push({ label: '已消耗' + (exactReady ? '（逐笔精确）' : '（估算）'), value: (exactReady ? '' : '≈') + symbolOf(USAGE_CURRENCY) + money(shown.cost, 3) });
        // 有子智能体时把两个口径摊开——不然「本对话花了多少」没法追溯。
        // 只有估算口径才拿得到这份拆分（精确路是按桶合的，见下面的分桶明细）。
        if (!exactReady && subCount > 0 && pricedMain !== null && pricedSub !== null) {
          usageRows.push({ label: '　主会话', value: symbolOf(USAGE_CURRENCY) + money(pricedMain.cost, 3) });
          usageRows.push({
            label: '　子智能体（' + String(subCount) + ' 个'
              + (subRead < subCount ? '，' + String(subCount - subRead) + ' 个没读到' : '') + '）',
            value: symbolOf(USAGE_CURRENCY) + money(pricedSub.cost, 3),
          });
        }
        usageRows.push({ label: '计费 tokens', value: compact(shown.tokens) });
        usageRows.push({ label: '缓存命中输入', value: compact(shown.cacheHit) });
        usageRows.push({ label: '未命中输入', value: compact(shown.cacheMiss) });
        usageRows.push({ label: '输出', value: compact(shown.output) });

        if (exactReady) {
          // 逐笔明细：每个桶一行（模型 + 时段 + 笔数 + 金额）。这正是精确口径存在的理由
          // ——让人看见「高峰那 152 笔花了多少、空闲那 134 笔花了多少」。
          for (const item of exact.rows) {
            const who = item.model === null ? '未知模型' : item.model;
            const when = item.peakKnown ? (item.peak ? '高峰' : '空闲') : '时段未知';
            const tag = item.estimated ? '（按 flash 估）' : '';
            usageRows.push({
              label: '　' + who + ' · ' + when + ' · ' + String(item.count) + ' 笔' + tag,
              value: symbolOf(USAGE_CURRENCY) + money(item.cost === null ? 0 : item.cost, 3),
            });
          }
          // WorkBuddy 那些桶的钱不在这里：它们扣的是积分，由另一对胶囊显示。
          if (exact.unpriced.length > 0) {
            const tokens = exact.unpriced.reduce((sum, item) => sum + item.tokens, 0);
            usageRows.push({
              label: '　未计入（WorkBuddy 路由，扣积分）',
              value: compact(tokens) + ' tokens',
            });
          }
          const sessionCount = Array.isArray(exactDoc.sessions) ? exactDoc.sessions.length : 0;
          usageRows.push({ label: '数据来源', value: '会话日志逐笔回放（' + String(sessionCount) + ' 个会话）' });
          if (Array.isArray(exactDoc.missing) && exactDoc.missing.length > 0) {
            usageRows.push({ label: '未覆盖', value: String(exactDoc.missing.length) + ' 个会话没有日志' });
          }
        } else {
          const model = PRICING[PRICING_MODEL] ?? PRICING['deepseek-flash'];
          usageRows.push({ label: '计价模型', value: model.label });
          usageRows.push({ label: '当前时段', value: peak ? '高峰' : '空闲' });
          usageRows.push({
            label: '单价（元/M）',
            value: String(peak ? model.cacheHit.peak : model.cacheHit.offPeak) + ' / '
              + String(peak ? model.cacheMiss.peak : model.cacheMiss.offPeak) + ' / '
              + String(peak ? model.output.peak : model.output.offPeak),
          });
          // 为什么退回估算：精确路失败的原因要看得见，否则「为什么带 ≈」永远是个谜。
          if (exactDoc !== null && exactDoc !== undefined && exactDoc.ok !== true) {
            usageRows.push({ label: '精确口径不可用', value: exactDoc.reason });
          } else if (exactDoc === null) {
            usageRows.push({ label: '精确口径', value: '正在读取…' });
          }
        }
      } else if (usage !== null && usage.ok !== true) {
        usageRows.push({ label: '状态', value: shortReason(usage.reason) });
        usageRows.push({ label: '原因', value: usage.reason });
      } else {
        usageRows.push({ label: '状态', value: '正在读取…' });
      }

      // 余额见底时转成警示色；读取失败或没有记录时用最弱的 caption 色，和「有数字」区分开。
      const low = hasBalance && groups.every((group) => group.amount <= 5);
      const balanceTone = !hasBalance ? ' dsd-meter-weak' : (low ? ' dsd-meter-alert' : '');
      const usageTone = priced === null ? ' dsd-meter-weak' : '';

      // ── WorkBuddy 两枚面板的明细 ──────────────────────────────────────────
      const wbBalanceRows = [];
      if (wbOk) {
        wbBalanceRows.push({ label: '剩余积分', value: creditBalanceText(wb.total) });
        if (wb.expiringSoon !== null && wb.expiringSoon > 0) {
          wbBalanceRows.push({ label: '3 天内到期', value: creditBalanceText(wb.expiringSoon) });
        }
        if (wb.nearestExpiryMs !== null) {
          wbBalanceRows.push({ label: '最近到期', value: new Date(wb.nearestExpiryMs).toLocaleString('zh-CN') });
        }
        wbBalanceRows.push({ label: '区域', value: regionLabelOf(wbRegion) });
        if (wb.accountName.length > 0) wbBalanceRows.push({ label: '账号', value: wb.accountName });
        // 这句是这枚面板存在的主要理由：把「真实值」这件事说透，否则用户会拿它
        // 跟旁边那枚估算值比大小，以为两者能对上。
        wbBalanceRows.push({ label: '性质', value: '真实值，来自 WorkBuddy 只读接口' });
        wbBalanceRows.push({ label: '刷新', value: '每 ' + String(WORKBUDDY_REFRESH_MS / 1000) + ' 秒' });
      } else if (wb !== null) {
        wbBalanceRows.push({ label: '状态', value: wbShortReason(wb.reason) });
        wbBalanceRows.push({ label: '原因', value: wb.reason });
        wbBalanceRows.push({ label: '区域', value: regionLabelOf(wbRegion) });
        wbBalanceRows.push({ label: '数据来源', value: 'dsh-connect-workbuddy 的只读路由' });
      } else {
        wbBalanceRows.push({ label: '状态', value: '正在读取…' });
        wbBalanceRows.push({ label: '区域', value: regionLabelOf(wbRegion) });
      }

      const wbSpendRows = [];
      /**
       * 实测那一组先写，估算只在它不可用时出现。
       *
       * 顺序不是排版偏好：面板是「这个数从哪来」的唯一解释，把估算那套口径（倍率、
       * 换算基准、精度）摆在一个实测数字下面，会让人以为这个实测值也是那么算出来的。
       */
      if (measuredReady) {
        wbSpendRows.push({ label: '实测消耗（合计）', value: creditSpendText(measured.credits) });
        // 主会话与子智能体分开列：账本按 sessionId 记账，合计里谁贡献了多少必须看得见，
        // 否则一个异常大的合计无从归因。
        for (const row of measured.rows) {
          wbSpendRows.push({
            label: row.main ? '　主会话' : '　子智能体',
            value: creditSpendText(row.credits) + '（' + String(row.calls) + ' 次计费调用）',
          });
        }
        wbSpendRows.push({ label: '计费调用', value: String(measured.calls) + ' 次' });
        /**
         * 按模型的拆分。
         *
         * 为什么要多这一组：本会话换了模型之后，合计是几个倍率乘出来的一个数，读者
         * 想知道「贵的那部分是哪个模型」只能自己去翻倍率表——而账本这边其实**知道**
         * 每一笔是哪个模型的（宿主把 model id 一路带到了记账处）。
         *
         * 只在真有拆分时显示：老版本宿主没有这个字段，此时整组不出现，而不是显示
         * 一行「无数据」——「宿主没说」不是关于花费的事实。
         */
        if (measured.models.length > 0) {
          wbSpendRows.push({
            label: '按模型',
            value: measured.models.length === 1 ? '单一模型，无需拆分' : String(measured.models.length) + ' 个模型',
          });
          for (const entry of measured.models) {
            wbSpendRows.push({
              label: '　' + entry.model,
              value: creditSpendText(entry.credits) + '（' + String(entry.calls) + ' 次）',
            });
          }
        }
        /**
         * 覆盖范围必须写明：账本只按**我们能报得出的会话 id** 求和。子会话 id 是从用量
         * 投影里取的（`consumptionIdsOf`），那一路读失败时手里只剩主会话 id，此刻的合计
         * 会**少算**子智能体花掉的那部分。少算不会报错、也不会显眼，所以只能明写出来——
         * 一个悄悄偏小的合计，比一个标着「可能不全」的合计危险得多。
         */
        if (!usageOk || subRead < subCount) {
          wbSpendRows.push({
            label: '覆盖范围',
            value: !usageOk
              ? '只含主会话：用量投影没读到，列不出子会话 id，子智能体那部分可能漏算'
              : '子会话未全部覆盖（' + String(subRead) + '/' + String(subCount) + '），合计可能偏小',
          });
        }
        // 这个 region 的累计花销，与「本会话花了多少」是两个问题。摆出来是为了让人能回答
        // 「是不是别人也在花这个账号」——那正是账本存在的理由。
        wbSpendRows.push({ label: '本区域累计消耗', value: creditSpendText(measured.regionTotal) + '（' + String(measured.regionSessions) + ' 个会话）' });
        /**
         * 「最近记账」与「快照时间」是两个不同的问题，所以两行都在。
         *
         * 快照时间是「这些数字是什么时候被读到的」，它永远很新；最近记账是「本会话
         * 最后一次真的被扣费是什么时候」。后者才是判断「这个数是不是还活着」的依据：
         * 一个十小时前扣过费的合计，即使快照是十秒前的，也说明这段时间本会话没花钱。
         *
         * 0 = 宿主没说或本会话还没被记过账，此时这一行整行不出现——不印「1970 年」，
         * 也不拿快照时间顶替。
         */
        wbSpendRows.push({ label: '快照时间', value: new Date(measured.asOfMs).toLocaleString('zh-CN') });
        if (measured.lastChargedAtMs > 0) {
          wbSpendRows.push({
            label: '最近记账',
            value: new Date(measured.lastChargedAtMs).toLocaleString('zh-CN')
              + '（' + elapsedTextOf(measured.asOfMs - measured.lastChargedAtMs) + '）',
          });
        }
        wbSpendRows.push({ label: '区域', value: regionLabelOf(wbRegion) });
        wbSpendRows.push({ label: '刷新', value: '每 ' + String(WORKBUDDY_REFRESH_MS / 1000) + ' 秒' });
        // 与余额面板的「性质」行同一职责：说清这个数的来源，否则用户会拿它跟估算值比大小。
        wbSpendRows.push({ label: '性质', value: '实测值，上游逐笔扣减的累计（非本插件折算）' });
      } else if (spend !== null) {
        wbSpendRows.push({ label: '估算消耗（合计）', value: '≈' + creditSpendText(spend.credits) });
        // 与金额那枚同款的拆分：主会话一行、子智能体逐个一行。子会话按**它自己**
        // 选中的模型折算；不是 WorkBuddy 模型的子会话不花积分，不掺进合计里。
        if (wbRegion !== null) {
          wbSpendRows.push({
            label: '　主会话',
            value: spendMain === null
              ? '未计入（主会话模型倍率未知）'
              : '≈' + creditSpendText(spendMain.credits) + '（x' + String(spendMain.multiplier) + '）',
          });
          for (const entry of subSpend) {
            const labelTail = entry.model === null ? '（模型未知）' : '（' + entry.model + '）';
            wbSpendRows.push({
              label: '　子智能体' + labelTail,
              value: entry.spend === null
                // 两种「不计入」必须分开说：一个是不花 WorkBuddy 积分（事实），
                // 一个是算不出来（读不到），混在一起前者会被误读成后者的失败。
                ? (entry.model !== null && workBuddyRegionOf(entry.selection) === null
                  ? '不计入（不是 WorkBuddy 的模型，不花积分）'
                  : '未计入（倍率未知，不猜）')
                : '≈' + creditSpendText(entry.spend.credits),
            });
          }
        }
        wbSpendRows.push({ label: '计费 tokens', value: compact(spend.tokens) });
        if (spendMain !== null) wbSpendRows.push({ label: '模型倍率', value: 'x' + String(spendMain.multiplier) });
        wbSpendRows.push({ label: '换算基准', value: String(WORKBUDDY_TOKENS_PER_CREDIT) + ' tokens/积分' });
        wbSpendRows.push({ label: '口径', value: 'token × 各自倍率 ÷ 基准（只计 WorkBuddy 模型的会话）' });
        // 置信度必须写在明面上。报告里 K 的不确定带跨约 6.6 倍，藏起来就成了假精确。
        wbSpendRows.push({ label: '精度', value: '估算值，量级可信' });
        if (wbModel !== null) wbSpendRows.push({ label: '计价模型', value: wbModel });
      } else if (!usageOk) {
        wbSpendRows.push({ label: '状态', value: '无用量' });
        wbSpendRows.push({ label: '原因', value: usage === null ? '正在读取…' : usage.reason });
      } else if (!wbOk) {
        // 余额读失败（`creditsError` / HTTP 错误 / …）**不是**「没有倍率」，可两者在
        // `spend === null` 这个结果上长得一模一样。所以这一条必须排在通用的「无倍率」
        // 之前：只要余额没读到，就先说余额，不从 `null` 反推成因——反推只能靠猜，
        // 而猜错的代价是把人引去查一个根本不存在的目录问题。
        wbSpendRows.push({ label: '状态', value: wb === null ? '正在读取…' : '余额未知' });
        if (wb === null) {
          // 余额那枚还在读（挂载瞬间 / 刚切区域）：消耗跟着它一起等，别在这时候编一个成因。
          wbSpendRows.push({ label: '原因', value: '余额还在读取中，读到之后再算消耗' });
        } else {
          // 「不显示」必须解释成「读不到」，不能让它读起来像「没花钱」——这两件事在
          // 一行「WB 消耗 —」里长得一模一样，而结论正好相反。
          wbSpendRows.push({
            label: '原因',
            value: '余额读取失败，因此不显示消耗（两枚胶囊来自同一次请求，'
              + '余额读不到时单给消耗，会读成「一个正常一个坏了」）',
          });
          // 这一行是修 §3.1 的关键：把「倍率到底有没有」照实写出来。
          // 有就说有（消除「上游没给倍率」这个误读），没有才说没有。
          if (knownMultiplier !== void 0) {
            wbSpendRows.push({ label: '模型倍率', value: 'x' + String(knownMultiplier) + '（已知，只是按当前口径不显示消耗）' });
          } else if (multiplierTable !== null && multiplierTable !== void 0 && wbModel !== null) {
            wbSpendRows.push({ label: '模型倍率', value: '这次没拿到（倍率表还没到，或上游确实没声明这个模型）' });
          }
          // 上游原话原样带出：这是「为什么余额读不到」的唯一可信答案。
          wbSpendRows.push({ label: '余额失败原因', value: wb.reason });
        }
        if (wbModel !== null) wbSpendRows.push({ label: '计价模型', value: wbModel });
      } else {
        wbSpendRows.push({ label: '状态', value: '无倍率' });
        // 「不显示」必须解释成「读不到」，不能让它读起来像「没花钱」——这两件事在
        // 一行「WB 消耗 —」里长得一模一样，而结论正好相反。
        wbSpendRows.push({
          label: '原因',
          value: wbModel === null
            ? '未能确定当前模型倍率：会话投影里没有模型 id'
              + '（只知道 provider，不足以在一份含二十多个模型的目录里挑出倍率，所以不猜）'
            : '未能确定当前模型倍率：上游目录里没有 ' + wbModel + ' 的 creditMultiplier'
              + '（倍率缺失不等于免费，所以不按 0 显示）',
        });
        if (wbModel !== null) wbSpendRows.push({ label: '计价模型', value: wbModel });
      }
      /**
       * 退回估算时**必须**交代原因：「这枚为什么带 ≈」是使用者会问的第一个问题，
       * 而不同原因指向完全不同的处置（装/重启对方插件、等下一轮账本、查代理）。
       * 只写「估算值」而不写为什么没用实测，等于把降级这件事藏起来。
       *
       * 「正在读取…」那一条不写：挂载瞬间还没读回来，报一个「读不到」会让人以为坏了。
       */
      if (!measuredReady && measuredWhy !== '' && measuredWhy !== '正在读取…') {
        wbSpendRows.push({ label: '未采用实测值的原因', value: measuredWhy });
      }
      // 这一行只属于估算口径。实测分支在自己那组里已经写过「性质」，不能重复写，
      // 否则同一份面板会同时声称「实测」和「估算值，非上游账单」。
      if (!measuredReady) wbSpendRows.push({ label: '性质', value: '估算值，非上游账单' });

      const wbBalanceTone = wbOk ? '' : ' dsd-meter-weak';
      /**
       * 实测到手就不再是「弱」的：这个数是上游自己记的扣减，不是折算出来的。
       * 只有落到估算或干脆没有数时才压暗——那时它确实只是个粗略参考。
       */
      const wbSpendTone = measuredReady ? '' : (spend === null ? ' dsd-meter-weak' : '');

      /**
       * 时段胶囊的面板：把「现在什么价」和「官网的完整边界」摊开。
       *
       * 面板里列出四个边界点，是因为胶囊上只能写「下一次」，而用户想问的是
       * 「今天到底哪几段贵」——那正是官网那段话，这里把它翻译成可对照的清单。
       * 「已知偏差」写的是 2027 年表未发布前的方向（高估）；2026 年内的假日与调休
       * 补班已由 HOLIDAYS_2026 / WORKDAYS_2026 精确覆盖，不构成偏差。
       */
      const peakRows = [
        { label: '当前时段', value: peak ? '高峰（2 倍价）' : '空闲（半价）' },
        { label: '下一次切换', value: peakState.nextLabel },
        { label: '高峰时段', value: PEAK_WINDOWS.map(([from, to]) => clockOf(from) + '–' + clockOf(to)).join('、') },
        { label: '适用日', value: '计价工作日（含调休补班的周末，法定假日收空闲价）' },
        { label: '空闲时段', value: '其余时间，含周末与法定假日' },
        { label: '已知偏差', value: '2027 年日历未发布，届时按周一至周五估算，可能略高估' },
      ];

      /**
       * **两套读数互斥显示**：本会话用 WorkBuddy 模型时只显示 WB 两枚，用 DeepSeek 时
       * 只显示 DeepSeek 两枚。这不是排版偏好，是口径问题——DeepSeek 那两枚的数字
       * 分别来自 `remote.account`（DeepSeek 账户余额）与官网单价折算（DeepSeek 金额），
       * 而此时钱实际花的是 WorkBuddy 积分：余额是另一份账户的，金额是按错误价目表
       * 折出来的假数字。把两套并排，等于在同一行里对同一件事给两个矛盾的答案。
       * 「本对话 ¥」在 WB 会话里因此整枚退场，而不是退成灰色——灰色仍在被阅读。
       */
      const showDeepSeek = wbRegion === null;
      return h('div', { className: 'dsd-meter-root' }, [
        showDeepSeek ? h(MeterPill, {
          key: 'balance',
          id: 'balance',
          icon: h(IconCoin, {}),
          text: balanceText,
          tone: balanceTone,
          panelTitle: '账户余额',
          rows: balanceRows,
          open: openPill === 'balance',
          setOpenPill,
        }) : null,
        showDeepSeek ? h(MeterPill, {
          key: 'usage',
          id: 'usage',
          icon: h(IconSpend, {}),
          text: usageText,
          tone: usageTone,
          panelTitle: '本对话消耗',
          rows: usageRows,
          open: openPill === 'usage',
          setOpenPill,
        }) : null,
        // WB 两枚整组不渲染（不是渲染成空胶囊）：本会话用的不是 WorkBuddy 的模型时，
        // 这两个数字与眼前这件事无关，留着只会占掉官方那排读数本就不多的宽度。
        wbRegion === null ? null : h(MeterPill, {
          key: 'wb-balance',
          id: 'wb-balance',
          icon: h(IconCredit, {}),
          text: wbBalanceText,
          tone: wbBalanceTone,
          panelTitle: 'WorkBuddy 积分（' + regionLabelOf(wbRegion) + '）',
          rows: wbBalanceRows,
          open: openPill === 'wb-balance',
          setOpenPill,
        }),
        wbRegion === null ? null : h(MeterPill, {
          key: 'wb-spend',
          id: 'wb-spend',
          icon: h(IconCreditSpend, {}),
          text: wbSpendText,
          tone: wbSpendTone,
          /**
           * 标题带上口径。要求是「胶囊、面板标题、面板明细」三处都能分清实测与估算，
           * 而标题是**收起状态之外**唯一一直看得见口径的地方——只说一句「本对话消耗的
           * 积分」，面板一旦滚到中间，就分不清眼前这个合计是账本还是折算。
           */
          panelTitle: measuredReady
            ? '本对话消耗的 WorkBuddy 积分（实测）'
            : (spend !== null
              ? '本对话消耗的 WorkBuddy 积分（估算）'
              // 连估算都没有时不能写「估算」：那是在声称有一个数、只是算出来的，
              // 而实际是这一枚根本没有数。标题必须跟着内容走。
              : '本对话消耗的 WorkBuddy 积分（无数据）'),
          rows: wbSpendRows,
          open: openPill === 'wb-spend',
          setOpenPill,
        }),
        // 时段那枚**始终显示**，与「用哪套读数」无关：单价随时段翻倍，这件事在两套口径下
        // 都成立。放在最后一位——它是背景信息，不该抢在两个具体金额前面。
        h(MeterPill, {
          key: 'window',
          id: 'window',
          icon: h(IconClock, {}),
          text: peakState.text,
          tone: peak ? ' dsd-meter-peak' : ' dsd-meter-offpeak',
          panelTitle: '计价时段',
          rows: peakRows,
          open: openPill === 'window',
          setOpenPill,
        }),
      ]);
    }

    /**
     * 需要注入的服务：**只有 `slots` 是硬依赖**——没有它连注册都做不了。
     *
     * `remote.account` 与 `remote.session` 刻意**不写进 inject**：Cordis 的 inject 是硬依赖，
     * 名字缺席时整个插件都不会激活。账户服务没挂载时，用量那枚胶囊本来还能正常工作，
     * 不该被一起拖下水。所以这两个改成运行时用 `ctx.get()` 可选读取（见 `serviceOf`），
     * 缺席时各自在胶囊上显示原因。
     */
    const inject = ['slots'];

    function apply(ctx) {
      ctx.effect(() => installStyle(), 'balance-meter:style');

      // `conversation.composer.dock` = 输入卡片下方的环境条目，正好和
      // 「19 轮 431 步 · 263 tok/s」那一排同处一个区域。
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'balance-meter',
        order: 50,
        inject: () => ({
          readBalance: () => readBalance(ctx),
          readUsage: (sessionId) => readUsage(ctx, sessionId),
          readExactUsage: (sessionIds) => readExactUsage(sessionIds),
          // WB 积分走 HTTP，不需要任何 ctx 服务——另一个插件没装时这里也只会在
          // 胶囊上写一句原因，绝不会把整个插件拖下水。
          readWorkBuddy: (region) => readWorkBuddy(region),
          // 消耗账本同样是一条只读 HTTP：请求只带 region（契约如此），本会话与子会话的
          // 匹配在渲染层做——一次 GET 拿回整个 region 的账，换会话不用重读。
          readWorkBuddyConsumption: (region) => readWorkBuddyConsumption(region),
        }),
      }, BalanceMeter));
    }

    return { inject, apply };
  },
});
