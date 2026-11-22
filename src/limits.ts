/**
 * OpenCode Go 用量的纯逻辑：额度表、撞墙判断、进度条、倒计时。
 *
 * 抽成纯函数是为了能测。UI 那一层没法自动验证，
 * 但「哪个模型会先被限流」「剩余时间怎么显示」这些是能精确断言的。
 *
 * 这个文件不允许引入运行时依赖。
 */

/** 三个计费窗口。 */
export type Window = "rolling" | "weekly" | "monthly"

/** 一个窗口的美元上限。 */
export type AccountWindows = Record<Window, number>

/**
 * Go 套餐的账户级总额度，单位美元。
 *
 * 来源：实测 `/console/api/go/status` 返回
 * fiveHour limitMicroCents = 1200000000，week = 3000000000，month = 6000000000。
 * Go Plus 和 Teams 的额度不同，所以这个值可以被配置覆盖。
 */
export const GO_ACCOUNT: AccountWindows = {
  rolling: 12,
  weekly: 30,
  monthly: 60,
}

/**
 * Go 套餐下各模型的月额度，单位美元，抄自官方定价页。
 *
 * 注意：这是文档声称的「单模型上限」，但实际实现不生效。
 * 官方 issue #60311（open）和 #54875（closed）都证实：Go 的 5h/周/月额度
 * 是所有付费模型共享的单一池，耗尽任何一个模型会锁住全部模型。
 * 所以这个表只作为定价参考，不能拿来当分母算「单模型还剩多少」。
 */
export const GO_MONTHLY: Record<string, number> = {
  "glm-5.3-flash": 60,
  "glm-5.3": 15,
  "glm-5.2": 60,
  "kimi-k3.1-pro": 15,
  "kimi-k3": 15,
  "kimi-k2.7-code": 60,
  "longcat-2.0": 60,
  "step-5-preview": 15,
  "mimo-v2.6-flash": 60,
  "mimo-v2.6-pro": 15,
  "mimo-v2.5": 60,
  "mimo-v2.5-pro": 15,
  "minimax-m3.1-flash": 20,
  "minimax-m3": 60,
  "muse-spark-1.3-contributor": 60,
  "muse-spark-1.2-contributor": 60,
  "qwen3.8-max": 15,
  "qwen3.8-flash": 30,
  "qwen3.7-plus": 60,
  "deepseek-v4.1-flash": 100,
  "deepseek-v4-pro": 15,
  "hy4-preview": 30,
  hy3: 60,
  "grok-4.7": 15,
  "gpt-6-luna": 15,
  "gpt-5.6-luna": 15,
  "claude-haiku-5-5": 15,
  "gemini-4-argon": 30,
}

/**
 * 单模型的三窗口上限，按文档公式算（5h = 月额度 × 20%，周 50%，月 100%）。
 *
 * 仅作参考：实测这个上限不生效（见 GO_MONTHLY 的注释）。保留函数是因为
 * 文档一旦改回按模型执行，面板可以直接拿来用，但当前 UI 不显示它。
 */
export function modelWindows(monthly: number): AccountWindows {
  return {
    rolling: monthly * 0.2,
    weekly: monthly * 0.5,
    monthly,
  }
}

export type Bottleneck = {
  /** 模型 ID，和 opencode-go/<id> 的后半段一致 */
  id: string
  /** 该模型的月额度（美元） */
  monthly: number
  /** 该模型的三窗口上限 */
  windows: AccountWindows
}

/**
 * 找出会先于账户总额度撞墙的模型。
 *
 * 判断标准：任一窗口的单模型上限小于账户上限。按最紧的月额度升序排，
 * 第一个就是最先被限流的。
 */
export function bottlenecks(
  account: AccountWindows,
  table: Record<string, number> = GO_MONTHLY,
): Bottleneck[] {
  const out: Bottleneck[] = []
  for (const [id, monthly] of Object.entries(table)) {
    const windows = modelWindows(monthly)
    if (
      windows.rolling < account.rolling ||
      windows.weekly < account.weekly ||
      windows.monthly < account.monthly
    ) {
      out.push({ id, monthly, windows })
    }
  }
  return out.sort((a, b) => a.monthly - b.monthly || a.id.localeCompare(b.id))
}

/**
 * ASCII 进度条。
 *
 * 不用 █░ 这类块字符：它们在东亚宽度里是 ambiguous，不同终端算 1 列或 2 列，
 * 窄面板里会把行撑破。ASCII 的宽度是确定的。
 */
export function bar(percent: number, width: number): string {
  const clamped = Math.max(0, Math.min(100, percent))
  const filled = Math.round((clamped / 100) * width)
  return "#".repeat(filled) + "-".repeat(Math.max(0, width - filled))
}

export type Level = "ok" | "warn" | "danger"

/**
 * 压力阈值。75% 起警告、90% 起危险，和官方内置插件的分级一致。
 *
 * 抽成常量是因为 level()、overall()、轨道分区三处都要用它，
 * 之前各写一份字面量，改一处就会让条的颜色和状态词互相打脸。
 */
export const WARN_AT = 75
export const DANGER_AT = 90

export function level(percent: number): Level {
  if (percent >= DANGER_AT) return "danger"
  if (percent >= WARN_AT) return "warn"
  return "ok"
}

/**
 * 距离重置还有多久。
 *
 * 超过一天显示天+小时，超过一小时显示时+分，否则只显示分。
 * 已经到期显示 now。
 */
export function countdown(resetsAt: number, now: number): string {
  const ms = resetsAt - now
  if (!Number.isFinite(ms) || ms <= 0) return "now"
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** 美元格式化，保留两位。 */
export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

/**
 * 小额美元格式化。
 *
 * 单笔请求的配额消耗通常在 $0.0001 到 $0.01 之间，两位小数会全变成 $0.00。
 * 小于一美元时保留四位，超过一美元回到两位。
 */
export function formatUsdFine(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0"
  if (value < 1) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

/**
 * 紧凑倒计时：`9d19h` / `3h12m` / `12m`，最长 6 字符、内部无空格。
 *
 * countdown() 的 `9d 19h` 中间那个空格让三行对不齐：列宽一旦固定，
 * 带空格的写法会把后半截挤到屏幕外，看着就是"时间零零散散"。
 */
export function formatReset(resetsAt: number, now: number): string {
  const ms = resetsAt - now
  if (!Number.isFinite(ms) || ms <= 0) return "now"
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  const pad = (n: number) => String(n).padStart(2, "0")
  if (days > 0) return `${days}d${pad(hours)}h`
  if (hours > 0) return `${hours}h${pad(minutes)}m`
  return `${minutes}m`
}

/**
 * 百分比格式化。
 *
 * 统一一位小数：之前 10% 以下带小数、以上取整，于是同一面板里
 * 写着 `45%` 的配上一根按 44.6% 画的条，读数自己先打起来。
 * 位数一致之后 padStart 才能真正右对齐，扫读时列是齐的。
 */
export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent)) return "?"
  return `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`
}

/** 取出「已用 / 上限」美元。 */
export function usd(meter: Meter, window?: Window): { used: number; limit: number } | null {
  const limit = window ? (meter.limitUsd ?? GO_ACCOUNT[window]) : meter.limitUsd
  if (!Number.isFinite(limit) || !limit || limit <= 0) return null
  const used = Number.isFinite(meter.usedUsd as number)
    ? (meter.usedUsd as number)
    : (limit * meter.percent) / 100
  return { used, limit }
}

/**
 * `$26.74 / $60.00`。
 *
 * 拿不到绝对值时返回空串，让调用方退回百分比列——不拿 0 冒充数据。
 */
export function formatUsdPair(meter: Meter, window?: Window): string {
  const value = usd(meter, window)
  if (!value) return ""
  return `$${value.used.toFixed(2)} / $${value.limit.toFixed(2)}`
}

/** 还剩多少美元，负数当 0（撞墙边缘不该显示 -0.31）。 */
export function remainingUsd(meter: Meter, window?: Window): number | null {
  const value = usd(meter, window)
  if (!value) return null
  return Math.max(0, value.limit - value.used)
}

export type Meter = {
  percent: number
  limited: boolean
  resetsAt: number
  /** 已用美元。API 的 micro-cents 能精确到 $0.0001，绝对值比百分比有用得多。 */
  usedUsd?: number
  /** 该窗口的美元上限。缺省时 UI 退回 GO_ACCOUNT 反推。 */
  limitUsd?: number
}

/**
 * 把宿主的 meter 归一化成统一结构。
 *
 * 宿主返回的 resetsAt 是 epoch 毫秒；Go 的 HTTP 接口返回的是 ISO 字符串。
 * 这里只接受毫秒，ISO 的转换放在调用方做，避免两种格式混进来。
 */
export function normalizeMeter(input: {
  percent?: number
  limited?: boolean
  resetsAt?: number
  usedUsd?: number
  limitUsd?: number
}): Meter {
  const meter: Meter = {
    percent: Number.isFinite(input.percent) ? Math.max(0, input.percent ?? 0) : 0,
    limited: input.limited === true,
    resetsAt: Number.isFinite(input.resetsAt) ? (input.resetsAt ?? 0) : 0,
  }
  // 绝对值是增量信息：拿不到就留空，让 UI 显式退回百分比，而不是显示 $0.00 冒充数据
  if (Number.isFinite(input.usedUsd)) meter.usedUsd = input.usedUsd
  if (Number.isFinite(input.limitUsd)) meter.limitUsd = input.limitUsd
  return meter
}

/** 三个窗口合起来的整体状态。 */
export type Overall = "ok" | "warn" | "danger" | "limited"

/**
 * 取三个窗口里最紧的那个来定整体状态。
 *
 * 任一窗口被限流就是 limited；否则看最高百分比。这和「哪个窗口先到期」
 * 无关——用户关心的是「现在还能不能继续用」，所以取最坏的那个。
 */
export function overall(meters: Record<Window, Meter>): Overall {
  const values = [meters.rolling, meters.weekly, meters.monthly]
  if (values.some((meter) => meter.limited)) return "limited"
  const highest = Math.max(...values.map((meter) => meter.percent))
  if (highest >= DANGER_AT) return "danger"
  if (highest >= WARN_AT) return "warn"
  return "ok"
}

/**
 * 三个窗口里最紧的那个，也就是最先撞墙的那个。
 *
 * 右上角原来只写「正常」，而条的颜色已经在说同一件事，等于白占最醒目的位置。
 * 换成「最紧的是哪个窗口 + 还剩多少美元」才是多出来的一格信息。
 */
export function tightest(meters: Record<Window, Meter>): { key: Window; meter: Meter } {
  const order: Window[] = ["rolling", "weekly", "monthly"]
  return order.reduce(
    (best, key) => (meters[key].percent > best.meter.percent ? { key, meter: meters[key] } : best),
    { key: order[0], meter: meters[order[0]] },
  )
}

export function overallLabel(value: Overall): string {
  if (value === "limited") return "已限流"
  if (value === "danger") return "即将限流"
  if (value === "warn") return "接近上限"
  return "正常"
}

/**
 * 进度条的形状：整格数，外加一个可选的半格。
 *
 * 半格是终端里能稳定表达的最小单位。U+2590 RIGHT HALF BLOCK（▐）的
 * East_Asian_Width 是 **N**，任何终端都算 1 列；而 █▉▊▋▌▍▎▏ 那一排八分位
 * 全是 **A（Ambiguous）**，东亚 locale 下会被某些终端算成 2 列，把行撑破。
 * 所以这里只做二分，不去追八分位。
 *
 * 旧版 fillPercent 用「非零至少一整格」兜住 Yoga 的取整，代价是 14 格里
 * 所有低于 7.14% 的值都被画成 7.14%：实测 5.3% 画成 1 格，虚高 1.8 个百分点，
 * 还和同一行写的 5.3% 打脸。改成半格量化以后，同样的值虚高减半。
 */
export type BarShape = { cells: number; half: boolean }

export function barShape(percent: number, cells: number): BarShape {
  if (!Number.isFinite(percent) || percent <= 0 || cells <= 0) return { cells: 0, half: false }
  const units = Math.max(1, Math.round((Math.min(100, percent) / 100) * cells * 2))
  return { cells: Math.floor(units / 2), half: units % 2 === 1 }
}

/**
 * 单行进度条的填充布局。
 *
 * filled 含半格那一列（半格画 ▐，左半填充右半轨道），halfAt=-1 表示没有半格。
 *
 * 这里曾经是两行高的圆角胶囊，端点用四象限块 ▟▜▙▛。宽度属性我验过是安全的
 * （EAW=N，不会被中文终端算成两列），但实际不好看：那些 glyph 是硬切的四分之一
 * 方块，条的左右边缘全成了锯齿；两行高还把标签挤到上行、数字分到两行，行距撑开。
 * 宽度安全不等于好看，撤了。
 */
export function barFill(percent: number, cells: number): { filled: number; halfAt: number } {
  const total = Math.max(0, Math.floor(cells))
  if (total === 0) return { filled: 0, halfAt: -1 }

  const shape = barShape(percent, total)
  const filled = shape.cells + (shape.half ? 1 : 0)
  const at = filled - 1
  return { filled, halfAt: shape.half && at >= 0 && at < total ? at : -1 }
}


