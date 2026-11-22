/**
 * limits.ts 的纯逻辑测试。
 *
 * 重点覆盖三类容易错的地方：
 * 1. 「先撞墙」的判断边界（等于账户额度算不算撞墙）
 * 2. 进度条的量化（半格边界、分区格数之和、画出来的和读数是否同源）
 * 3. 倒计时跨天/跨小时的进位
 *
 * 运行：npm test（verify 会先 build）
 */
import assert from "node:assert/strict"
import { test } from "node:test"

import {
  bar,
  barShape,
  bottlenecks,
  barFill,
  countdown,
  formatPercent,
  formatReset,
  formatUsd,
  formatUsdPair,
  GO_ACCOUNT,
  GO_MONTHLY,
  level,
  modelWindows,
  normalizeMeter,
  overall,
  overallLabel,
  remainingUsd,
  tightest,
  usd,
} from "../dist/limits.js"

// ---------- modelWindows ----------

test("modelWindows: 5h 是月额度的 20%，周是 50%", () => {
  const w = modelWindows(60)
  assert.equal(w.rolling, 12)
  assert.equal(w.weekly, 30)
  assert.equal(w.monthly, 60)
})

test("modelWindows: 月额度 15 的模型三窗口都低于账户额度", () => {
  const w = modelWindows(15)
  assert.equal(w.rolling, 3)
  assert.equal(w.weekly, 7.5)
  assert.ok(w.rolling < GO_ACCOUNT.rolling)
  assert.ok(w.weekly < GO_ACCOUNT.weekly)
  assert.ok(w.monthly < GO_ACCOUNT.monthly)
})

// ---------- bottlenecks ----------

test("bottlenecks: 月额度等于账户额度的模型不算撞墙", () => {
  // GLM-5.3-Flash 是 $60，和账户月额度相同，三窗口刚好持平，不该出现在列表里
  const list = bottlenecks(GO_ACCOUNT)
  assert.ok(!list.some((item) => item.id === "glm-5.3-flash"))
})

test("bottlenecks: 月额度低于账户的模型全部命中", () => {
  const list = bottlenecks(GO_ACCOUNT)
  for (const item of list) {
    assert.ok(item.monthly < GO_ACCOUNT.monthly, `${item.id} 月额度 ${item.monthly} 不该命中`)
  }
})

test("bottlenecks: 按月额度升序，最先撞墙的排最前", () => {
  const list = bottlenecks(GO_ACCOUNT)
  for (let i = 1; i < list.length; i++) {
    assert.ok(list[i - 1].monthly <= list[i].monthly)
  }
  assert.ok(list[0].monthly <= 15, `第一个应该是 $15 档，实际 ${list[0].monthly}`)
})

test("bottlenecks: 空表返回空数组", () => {
  assert.deepEqual(bottlenecks(GO_ACCOUNT, {}), [])
})

test("bottlenecks: 自定义账户额度会改变命中结果", () => {
  // 账户额度调到 $200 时，连 DeepSeek V4.1 Flash（$100）也算撞墙
  const list = bottlenecks({ rolling: 40, weekly: 100, monthly: 200 })
  assert.ok(list.some((item) => item.id === "deepseek-v4.1-flash"))
})

test("GO_MONTHLY: 每个值都是正数", () => {
  for (const [id, value] of Object.entries(GO_MONTHLY)) {
    assert.ok(Number.isFinite(value) && value > 0, `${id} 的额度不合法: ${value}`)
  }
})

// ---------- bar ----------

test("bar: 0% 全是空格线", () => {
  assert.equal(bar(0, 10), "----------")
})

test("bar: 100% 全满", () => {
  assert.equal(bar(100, 10), "##########")
})

test("bar: 50% 正好一半", () => {
  assert.equal(bar(50, 10), "#####-----")
})

test("bar: 总宽度恒等于参数", () => {
  for (const percent of [0, 1, 33.3, 50, 99.9, 100]) {
    assert.equal(bar(percent, 12).length, 12)
  }
})

test("bar: 超过 100 会截断而不是撑长", () => {
  assert.equal(bar(150, 10).length, 10)
  assert.equal(bar(150, 10), "##########")
})

test("bar: 负数当 0 处理", () => {
  assert.equal(bar(-5, 10), "----------")
})

// ---------- level ----------

test("level: 75 以下正常", () => {
  assert.equal(level(0), "ok")
  assert.equal(level(74.9), "ok")
})

test("level: 75 起警告", () => {
  assert.equal(level(75), "warn")
  assert.equal(level(89.9), "warn")
})

test("level: 90 起危险", () => {
  assert.equal(level(90), "danger")
  assert.equal(level(100), "danger")
})

// ---------- countdown ----------

test("countdown: 已经到期显示 now", () => {
  assert.equal(countdown(1000, 2000), "now")
  assert.equal(countdown(1000, 1000), "now")
})

test("countdown: 不足一小时只显示分钟", () => {
  assert.equal(countdown(0, -30 * 60_000), "30m")
})

test("countdown: 超过一小时显示时分", () => {
  assert.equal(countdown(0, -90 * 60_000), "1h 30m")
})

test("countdown: 超过一天显示天和小时", () => {
  assert.equal(countdown(0, -((26 * 60 + 5) * 60_000)), "1d 2h")
})

test("countdown: resetsAt 非有限值时显示 now", () => {
  assert.equal(countdown(NaN, 0), "now")
})

// ---------- formatReset ----------

test("formatReset: 紧凑写法，内部无空格", () => {
  assert.equal(formatReset(0, -((9 * 24 + 19) * 60 * 60_000)), "9d19h")
  assert.equal(formatReset(0, -((3 * 60 + 12) * 60_000)), "3h12m")
  assert.equal(formatReset(0, -(42 * 60_000)), "42m")
})

test("formatReset: 单位数字补零，三行的个位十位都对齐", () => {
  assert.equal(formatReset(0, -((24 + 4) * 60 * 60_000)), "1d04h")
  assert.equal(formatReset(0, -((3 * 60 + 5) * 60_000)), "3h05m")
  assert.equal(formatReset(0, -((2 * 24 + 7) * 60 * 60_000)), "2d07h")
})

test("formatReset: 到期与非法值都给 now", () => {
  assert.equal(formatReset(1000, 2000), "now")
  assert.equal(formatReset(NaN, 0), "now")
})

test("formatReset: 任何取值都不得超过 6 列且不含空格", () => {
  for (let minutes of [1, 59, 60, 90, 1439, 1440, 10 * 24 * 60 + 23 * 60]) {
    const text = formatReset(0, -minutes * 60_000)
    assert.ok(!text.includes(" "), `${minutes} 分钟输出了空格: [${text}]`)
    assert.ok(text.length <= 6, `${text} 超过 6 列`)
  }
})

// ---------- formatPercent ----------

test("formatPercent: 0 显示 0.0%", () => {
  assert.equal(formatPercent(0), "0.0%")
})

test("formatPercent: 小数位恒定，任何量级都一位", () => {
  assert.equal(formatPercent(0.7), "0.7%")
  assert.equal(formatPercent(0.04), "0.0%")
  assert.equal(formatPercent(2), "2.0%")
  assert.equal(formatPercent(9.94), "9.9%")
  assert.equal(formatPercent(12.4), "12.4%")
  assert.equal(formatPercent(44.5682), "44.6%")
})

test("formatPercent: 超过 100 截断，且不会写出 100.4%", () => {
  assert.equal(formatPercent(150), "100.0%")
  assert.equal(formatPercent(99.96), "100.0%")
})

test("formatPercent: 负数当 0", () => {
  assert.equal(formatPercent(-3), "0.0%")
})

test("formatPercent: 非有限值显示问号", () => {
  assert.equal(formatPercent(NaN), "?")
})

// ---------- formatUsd ----------

test("formatUsd: 保留两位小数", () => {
  assert.equal(formatUsd(12), "$12.00")
  assert.equal(formatUsd(7.5), "$7.50")
  assert.equal(formatUsd(0.0043), "$0.00")
})

// ---------- normalizeMeter ----------

test("normalizeMeter: 缺字段时给出安全默认值", () => {
  assert.deepEqual(normalizeMeter({}), { percent: 0, limited: false, resetsAt: 0 })
})

test("normalizeMeter: 负数百分比归零", () => {
  assert.equal(normalizeMeter({ percent: -3 }).percent, 0)
})

test("normalizeMeter: 保留 limited 和 resetsAt", () => {
  const m = normalizeMeter({ percent: 42, limited: true, resetsAt: 123 })
  assert.deepEqual(m, { percent: 42, limited: true, resetsAt: 123 })
})

// ---------- overall ----------

/** 造一个 meter，只关心 percent 和 limited。 */
const meter = (percent, limited = false) => ({ percent, limited, resetsAt: 0 })

test("overall: 三个窗口都低时正常", () => {
  assert.equal(overall({ rolling: meter(1), weekly: meter(2), monthly: meter(3) }), "ok")
})

test("overall: 任一窗口到 75 就警告", () => {
  assert.equal(overall({ rolling: meter(75), weekly: meter(1), monthly: meter(1) }), "warn")
})

test("overall: 任一窗口到 90 就危险", () => {
  assert.equal(overall({ rolling: meter(1), weekly: meter(90), monthly: meter(1) }), "danger")
})

test("overall: limited 优先于百分比", () => {
  assert.equal(overall({ rolling: meter(1, true), weekly: meter(1), monthly: meter(1) }), "limited")
})

test("overallLabel: 四种状态都有文案", () => {
  assert.equal(overallLabel("ok"), "正常")
  assert.equal(overallLabel("warn"), "接近上限")
  assert.equal(overallLabel("danger"), "即将限流")
  assert.equal(overallLabel("limited"), "已限流")
})

// ---------- barShape（取代旧 fillPercent）----------

/**
 * 旧版 fillPercent 把「非零至少一整格」写成 Math.max(100/cells, ...)，
 * 实测 5.3048% 被画成 7.14%（虚高 1.8 个百分点），还和同一行写的数字打脸。
 * 下面这几条用例钉住的就是这三个真实值。
 */
test("barShape: 用本机实测的三个值核对半格量化", () => {
  assert.deepEqual(barShape(5.3048, 14), { cells: 0, half: true })
  assert.deepEqual(barShape(12.0168, 14), { cells: 1, half: true })
  assert.deepEqual(barShape(44.5682, 14), { cells: 6, half: false })
})

test("barShape: 0 什么都不画", () => {
  assert.deepEqual(barShape(0, 14), { cells: 0, half: false })
})

test("barShape: 非零极小值至少给半个格，不再虚高到一整格", () => {
  assert.deepEqual(barShape(0.1, 14), { cells: 0, half: true })
  assert.deepEqual(barShape(0.9, 14), { cells: 0, half: true })
})

test("barShape: 100 铺满，超过 100 也不溢出", () => {
  assert.deepEqual(barShape(100, 14), { cells: 14, half: false })
  assert.deepEqual(barShape(150, 14), { cells: 14, half: false })
})

test("barShape: 非法输入与零格宽都不画", () => {
  assert.deepEqual(barShape(NaN, 14), { cells: 0, half: false })
  assert.deepEqual(barShape(-5, 14), { cells: 0, half: false })
  assert.deepEqual(barShape(50, 0), { cells: 0, half: false })
})

test("barShape: 画出来的宽度与真实值的偏差不超过半个格", () => {
  for (const cells of [10, 14, 20, 26, 40]) {
    for (const percent of [0.05, 3, 5.3048, 12.0168, 25, 44.5682, 74.9, 76, 90, 99.9, 100]) {
      const shape = barShape(percent, cells)
      const drawn = shape.cells + (shape.half ? 0.5 : 0)
      const want = (Math.min(100, percent) / 100) * cells
      assert.ok(
        Math.abs(drawn - want) <= 0.5 + 1e-9,
        `${percent}% / ${cells} 格：画 ${drawn} 格，该画 ${want.toFixed(3)} 格`,
      )
    }
  }
})

test("barShape: 格子越宽误差越小（自适应加宽的意义所在）", () => {
  const err = (cells) => {
    const s = barShape(5.3048, cells)
    return Math.abs(s.cells + (s.half ? 0.5 : 0) - (5.3048 / 100) * cells) / cells * 100
  }
  assert.ok(err(26) < err(14), `26 格应当比 14 格准：${err(14).toFixed(2)}% vs ${err(26).toFixed(2)}%`)
})

// ---------- barFill（单行条的填充布局）----------
// 这里曾经是两行高的圆角胶囊，端点用四象限块 ▟▜▙▛。宽度属性我验过安全（EAW=N），
// 但字体把那些 glyph 画成硬切的四分之一方块，条的左右边缘全成锯齿，两行高还把
// 标签和数字劈成两行撑开行距。宽度安全不等于好看，退回单行；胶囊留下的
// halfAt 语义（哪一列只吃掉一半）继续用 ▐ 表达。

test("barFill: 填充列数不超过轨道格数", () => {
  for (let cells = 1; cells <= 40; cells++) {
    for (const percent of [0, 0.05, 3, 12.0168, 45.8, 90, 97.5, 100, 150]) {
      const { filled } = barFill(percent, cells)
      assert.ok(filled >= 0 && filled <= cells, `${percent}% / ${cells} 格：filled=${filled} 越界`)
    }
  }
})

test("barFill: 半格落在 filled 的最后一列", () => {
  const a = barFill(45.8, 19)
  assert.equal(a.filled, 9)
  assert.equal(a.halfAt, a.filled - 1)
  const b = barFill(97.5, 19)
  assert.equal(b.filled, 19)
  assert.equal(b.halfAt, 18)
})

test("barFill: 没有半格时 halfAt 为 -1", () => {
  assert.deepEqual(barFill(0, 19), { filled: 0, halfAt: -1 })
  assert.deepEqual(barFill(100, 19), { filled: 19, halfAt: -1 })
})

test("barFill: 不足一整格只给半格，不虚高一整格", () => {
  const a = barFill(0.05, 18)
  assert.equal(a.filled, 1)
  assert.equal(a.halfAt, 0)
  // 18 格里半格是 2.78%，旧规则会染整整一格（5.56%）
  assert.equal((a.halfAt + 0.5) / 18 * 100, 2.7777777777777777)
})

test("barFill: 非法输入与零格宽都不画", () => {
  assert.deepEqual(barFill(NaN, 18), { filled: 0, halfAt: -1 })
  assert.deepEqual(barFill(-5, 18), { filled: 0, halfAt: -1 })
  assert.deepEqual(barFill(50, 0), { filled: 0, halfAt: -1 })
})

test("barFill: 整格 + 半格 + 空底恰好铺满轨道", () => {
  for (let cells = 1; cells <= 32; cells++) {
    for (const percent of [0.1, 12.0168, 45.8, 75, 97.5, 100]) {
      const { filled, halfAt } = barFill(percent, cells)
      const solid = filled - (halfAt >= 0 ? 1 : 0)
      const blank = Math.max(0, cells - filled)
      assert.equal(
        solid + (halfAt >= 0 ? 1 : 0) + blank,
        cells,
        `${percent}% / ${cells} 格：单行渲染会留白或溢出`,
      )
    }
  }
})

// ---------- 美元读数 ----------

test("usd: API 给了绝对值时直接用它", () => {
  const m = { percent: 44.5682, limited: false, resetsAt: 0, usedUsd: 26.7409, limitUsd: 60 }
  assert.deepEqual(usd(m, "monthly"), { used: 26.7409, limit: 60 })
  assert.equal(formatUsdPair(m, "monthly"), "$26.74 / $60.00")
  assert.equal(remainingUsd(m, "monthly").toFixed(2), "33.26")
})

test("usd: 只有百分比时（走宿主接口那条路）用账户额度表反推", () => {
  const m = { percent: 50, limited: false, resetsAt: 0 }
  assert.deepEqual(usd(m, "weekly"), { used: 15, limit: 30 })
  assert.equal(formatUsdPair(m, "weekly"), "$15.00 / $30.00")
})

test("usd: 拿不到上限就返回 null，格式化成空串而不是假 $0.00", () => {
  const m = { percent: 12, limited: false, resetsAt: 0, usedUsd: 3 }
  assert.equal(usd(m), null)
  assert.equal(formatUsdPair(m), "")
  assert.equal(remainingUsd(m), null)
})

test("usd: 超额时剩余额度归零，不显示负数", () => {
  const m = { percent: 108, limited: false, resetsAt: 0, usedUsd: 65, limitUsd: 60 }
  assert.equal(remainingUsd(m, "monthly"), 0)
})

test("normalizeMeter: 绝对值缺省时不塞 key，保持结构干净", () => {
  assert.deepEqual(normalizeMeter({ percent: 1, usedUsd: Number.NaN }), {
    percent: 1,
    limited: false,
    resetsAt: 0,
  })
  assert.deepEqual(normalizeMeter({ percent: 1, usedUsd: 0.5, limitUsd: 12 }).usedUsd, 0.5)
})

// ---------- tightest ----------

test("tightest: 返回百分比最高的窗口", () => {
  const found = { rolling: meter(5.3048), weekly: meter(44.5682), monthly: meter(12.0168) }
  assert.equal(tightest(found).key, "weekly")
})

test("tightest: 三个相同取第一个，不返回 undefined", () => {
  const found = { rolling: meter(1), weekly: meter(1), monthly: meter(1) }
  assert.equal(tightest(found).key, "rolling")
})
