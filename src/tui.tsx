/** @jsxImportSource @opentui/solid */

import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { BoxRenderable } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"

import { desaturateTo, dimColor, FALLBACK, MAX_SAT } from "./color.js"
import { byModelSince, readLedger, windowSince, type Entry } from "./ledger.js"
import {
  barFill,
  formatPercent,
  formatReset,
  formatUsdFine,
  level,
  overall,
  overallLabel,
  remainingUsd,
  tightest,
  type Meter,
  type Window,
} from "./limits.js"
import { fetchGoMeters, modelSlug, type GoMeters } from "./source.js"

/** 拉取间隔。Go 的百分比变化很慢，60 秒足够，也不至于把接口打热。 */
const POLL_MS = 60_000
/** 倒计时单独刷新，比轮询快一倍，看起来才像在走。 */
const CLOCK_MS = 30_000
/** 轨道最少几格。比这更窄就先把倒计时列让出去。 */
const BAR_MIN_CELLS = 8
/**
 * 标签列宽：5 列右对齐（month 最长），外加 1 列与进度条的间隔。
 *
 * 标签右对齐后三条的进度条起点在同一条竖线上，`5h` 不会孤零零缩在左边。
 * 最紧窗口不再用行首 `>` 标记，改成标签本身用该窗口的状态色加粗。
 */
const LABEL_WIDTH = 6
/** 百分比列宽：45.8% 占 5 字符，100.0% 占 6 字符。 */
const PERCENT_WIDTH = 6
/** 倒计时列宽：9d18h 最长 6 字符。 */
const RESET_WIDTH = 6
/**
 * 圆角框内（去掉左右边框和左右各 1 列内边距后）至少要这么宽，才同时放百分比和倒计时两列。
 *
 * 固定列 = 标签 6 + 空格 1 + 百分比 6 + 空格 1 + 倒计时 6 = 20 列，
 * 外加轨道（至少 10 格）刚好 30 列；再窄就宁可丢倒计时，
 * 也不能让轨道缩到几格——那等于把精度扔掉。
 */
const NEED_FULL = 30
/**
 * 持久化 key，和插件 id 一致，换插件时不会串。
 *
 * 标题行右侧剩余金额的显隐不再用固定列数阈值：完整说明「· week 还剩 $6.34」
 * 要 36 列（5h 只要 34 列），固定阈值会让 week/month 溢出被裁；
 * 现在由 summaryDetail 按真实显示列数动态决定完整 / 紧凑 / 隐藏（见 textCells）。
 */
const STORAGE_KEY = "opencode-go-gauge"

const LABELS: Record<Window, string> = {
  rolling: "5h",
  weekly: "week",
  monthly: "month",
}

const WINDOWS: Window[] = ["rolling", "weekly", "monthly"]

/**
 * 跨组件实例保留的最近一次数据。
 *
 * 宿主在切换会话时会重建 `sidebar.content` 的插件组件（进出子会话都会），组件内的
 * signal 随之清零；没有这层缓存的话，每次切回主会话都要从「读取中…」重新拉一遍。
 * 缓存只在插件模块内有效（进程退出即消失），不落盘。
 */
type GaugeCache = {
  meters: GoMeters | null
  entries: Entry[]
  error: string | null
  /** 最近一次 load 结束的时间（epoch ms），用于判断缓存是否还新鲜。 */
  fetchedAt: number
}
const gaugeCache: GaugeCache = { meters: null, entries: [], error: null, fetchedAt: 0 }

/**
 * 模型名按显示宽度截断，给右侧金额列让位。
 *
 * 模型名大多是 ASCII，但个别自定义 provider 的 ID 可能带中文；
 * 统一按 2 列算宽字符，超出时用 1 列的省略号收尾。
 */
function fitModel(value: string, max: number): string {
  if (max <= 1) return "…"
  let width = 0
  let out = ""
  for (const char of value) {
    const w = (char.codePointAt(0) ?? 0) > 0xff ? 2 : 1
    if (width + w > max - 1) return out + "…"
    out += char
    width += w
  }
  return value
}

/** 估算一串文本在终端里的显示列数（宽字符 2 列，其余 1 列），用于标题行宽度预算。 */
function textCells(value: string): number {
  let width = 0
  for (const char of value) width += (char.codePointAt(0) ?? 0) > 0xff ? 2 : 1
  return width
}

function Panel(props: { context: Context }) {
  // 颜色必须用 memo 包一层：主题切换时 context.theme 会变，
  // 直接写成 const 只会在组件初始化时算一次，之后永远停在旧主题上。
  const baseColor = createMemo(() => desaturateTo(props.context.theme.text.base, MAX_SAT, FALLBACK.text))
  const mutedColor = createMemo(() => desaturateTo(props.context.theme.text.muted, MAX_SAT, FALLBACK.muted))
  // accent 取主题主色。注意不能取 text.action.primary.base——
  // 那个在主题定义里就是 $text.base（白），是按钮文字色，不是主色。
  // 主色在 selected 状态：action.primary.$selected = $hue.interactive.200。
  const accent = createMemo(() => {
    const action = props.context.theme.text.action.primary
    const raw = action.selected ?? action.focused
    return raw ? desaturateTo(raw, MAX_SAT, FALLBACK.warning) : FALLBACK.warning
  })
  const okColor = createMemo(() =>
    desaturateTo(props.context.theme.text.feedback.success.base, MAX_SAT, FALLBACK.success),
  )
  const warnColor = createMemo(() =>
    desaturateTo(props.context.theme.text.feedback.warning.base, MAX_SAT, FALLBACK.warning),
  )
  const errColor = createMemo(() =>
    desaturateTo(props.context.theme.text.feedback.error.base, MAX_SAT, FALLBACK.error),
  )

  // 轨道淡底：让三条读起来是一组同长度的轨道，不参与表达用量多少。
  // 用主题次要文字色再压暗一档：细线轨道（─）需要比实心色块略亮才看得清，
  // 同时仍比读数暗得多，不会抢注意力。
  const trackFill = createMemo(() => dimColor(mutedColor(), 0.8))
  // 细分隔线跟主题边框色走，比正文的 faint 更轻，不跟读数抢注意力。
  const lineColor = createMemo(() => desaturateTo(props.context.theme.border.base, MAX_SAT, FALLBACK.border))

  const [prefs, setPrefs] = props.context.storage.store(STORAGE_KEY, {
    initial: { open: true },
  })

  // 初始值取模块级缓存：组件被宿主重建时先用上次的数据渲染，不在界面上闪「读取中…」
  const [meters, setMeters] = createSignal<GoMeters | null>(gaugeCache.meters)
  const [entries, setEntries] = createSignal<Entry[]>(gaugeCache.entries)
  const [error, setError] = createSignal<string | null>(gaugeCache.error)
  const [now, setNow] = createSignal(Date.now())
  /** 面板自己的列数，由布局量出来。上一版就是没量这个，才要了 30 列数字把行撑爆。 */
  const [panelCells, setPanelCells] = createSignal(0)
  /** 轨道真实渲染出来的列数：量化分母必须用它，不能拿预算去推算，推高了照样裁切。 */
  const [trackCells, setTrackCells] = createSignal(0)

  /**
   * 固定列预算：标签 + 百分比（+ 倒计时，取决于框内宽度）。
   *
   * panelCells 量的是根内容宽（已扣掉根的左右留白），圆角框还要占
   * 2 列边框 + 左右各 1 列内边距，所以框内可用宽度是 total - 4。
   */
  const budget = createMemo(() => {
    const total = panelCells()
    const inner = Math.max(0, total - 4)
    const withReset = total === 0 || inner >= NEED_FULL
    return { total, inner, withReset }
  })

  const cells = createMemo(() => Math.max(1, trackCells() || BAR_MIN_CELLS))

  let alive = true

  const attach = (read: (el: BoxRenderable) => number, write: (n: number) => void) => (el: BoxRenderable) => {
    const sync = () => write(read(el))
    sync()
    el.onSizeChange = sync
  }

  // 根 box 的 width 含左右 padding，减 2 才是内容宽（与足迹的 panelWidth 口径一致）
  const attachPanel = attach((el) => Math.max(0, el.width - 2), setPanelCells)
  const attachTrack = attach((el) => el.width, setTrackCells)

  const load = async () => {
    // 账本和接口是两条独立的数据源，账本读失败不该拖垮配额显示
    const nextEntries = readLedger()
    gaugeCache.entries = nextEntries
    if (alive) setEntries(nextEntries)

    // 先试宿主自带的接口：有 Console 登录态时它能直接给 go 字段。
    // 本机只有 API key，这个分支通常拿不到，所以下面还有一条 API 兜底。
    try {
      const res = await props.context.client.experimental.usage.limits()
      const go = res.data?.go
      if (go) {
        const next: GoMeters = {
          rolling: { percent: go.rolling.percent, limited: go.rolling.limited, resetsAt: go.rolling.resetsAt },
          weekly: { percent: go.weekly.percent, limited: go.weekly.limited, resetsAt: go.weekly.resetsAt },
          monthly: { percent: go.monthly.percent, limited: go.monthly.limited, resetsAt: go.monthly.resetsAt },
        }
        gaugeCache.meters = next
        gaugeCache.error = null
        gaugeCache.fetchedAt = Date.now()
        if (!alive) return
        setMeters(next)
        setError(null)
        return
      }
    } catch {
      /* 宿主接口不可用时静默降级，错误交给下面那条路报 */
    }

    const result = await fetchGoMeters()
    if (result.kind === "ok") {
      gaugeCache.meters = result.meters
      gaugeCache.error = null
      gaugeCache.fetchedAt = Date.now()
      if (!alive) return
      setMeters(result.meters)
      setError(null)
      return
    }
    gaugeCache.error = result.message
    gaugeCache.fetchedAt = Date.now()
    if (!alive) return
    setError(result.message)
  }

  // 切会话导致组件重建时：缓存还新鲜就直接显示旧值，等它过期再刷新，不重复打接口；
  // 缓存过期或还没有数据才立刻 load（旧值仍会先显示，新数据回来静默替换）。
  let kick: ReturnType<typeof setTimeout> | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  const age = Date.now() - gaugeCache.fetchedAt
  if (gaugeCache.meters && age >= 0 && age < POLL_MS) {
    kick = setTimeout(() => {
      void load()
      poll = setInterval(load, POLL_MS)
    }, Math.max(1000, POLL_MS - age))
  } else {
    void load()
    poll = setInterval(load, POLL_MS)
  }
  const clock = setInterval(() => setNow(Date.now()), CLOCK_MS)
  onCleanup(() => {
    alive = false
    if (kick) clearTimeout(kick)
    if (poll) clearInterval(poll)
    clearInterval(clock)
  })

  // 当前模型，响应式：切到非 Go 模型时整块隐藏
  const current = createMemo(() => props.context.ui.model.current())
  const slug = createMemo(() => modelSlug(current()?.providerID, current()?.modelID))

  const state = createMemo(() => (meters() ? overall(meters()!) : null))
  const tight = createMemo(() => (meters() ? tightest(meters()!) : null))

  /**
   * 标题行右侧的补充说明（状态词后面的部分）。
   *
   * 正常态只写「正常」两个字：剩下多少美元是三个窗口里最紧那个的属性，
   * 挂在状态词后面既不说明是谁的额度，也不值得占宽度。
   * 只有真的接近上限/即将限流时，才值得花字说清是哪个窗口、还剩多少——
   * 那才是决定「要不要收着点」的数字。
   *
   * 状态词本身由标题行单独渲染（状态色加粗），这里只返回后面的灰色说明，
   * 两段之间那个空格由标题行的 gap 负责，所以这里不再带前导空格。
   *
   * 宽度按真实显示列数动态算，放不下时逐级降级，绝不溢出被裁：
   *   宽 → 「· week 还剩 $6.34」；稍窄 → 「· week 剩 $6.34」；再窄 → 只留状态词。
   * 之前固定按「5h」（2 列）估算成 34 列，换成 week/month 或金额到两位数就截断。
   */
  const summaryDetail = createMemo(() => {
    const value = state()
    const found = meters()
    // 正常态不解释；已限流时额度已经用完，「还剩 $0.00」没有信息量，只留状态词
    if (!value || !found || value === "ok" || value === "limited") return ""
    const total = panelCells()
    if (total <= 0) return ""
    const top = tightest(found)
    const left = remainingUsd(top.meter, top.key)
    if (left === null) return ""
    const money = `$${left.toFixed(2)}`
    // 标题「◆ Go 用量」9 列 + gap 1 + 状态词（全中文，每字 2 列）+ gap 1
    const fixed = 9 + 1 + textCells(overallLabel(value)) + 1
    const full = `· ${LABELS[top.key]} 还剩 ${money}`
    if (fixed + textCells(full) <= total) return full
    const short = `· ${LABELS[top.key]} 剩 ${money}`
    if (fixed + textCells(short) <= total) return short
    return ""
  })

  /**
   * 账本里每个模型在 5 小时窗口内的消耗。
   *
   * 只给消耗不给分母：官方文档说每个模型有自己的额度（月额度的 20%/50%/100%），
   * 但实际实现是所有付费模型共享账户级的单一池（issue #60311、#54875），
   * 耗尽任何一个模型的窗口会锁住全部模型。给单模型分母会误导。
   */
  const perModel = createMemo(() => {
    const value = meters()
    if (!value) return []
    const since = windowSince(value.rolling.resetsAt, "rolling")
    return byModelSince(entries(), since)
  })

  const statusColor = () => {
    const value = state()
    if (value === "limited" || value === "danger") return errColor()
    if (value === "warn") return warnColor()
    return okColor()
  }

  /**
   * 填充色只由 level 决定，同状态同色。
   *
   * 这里曾经按用量再压一档明度，想让低用量"轻"一点。实结果是三行里
   * 越过 40% 的那条变成另一种绿——三条都在"正常"，颜色却先分裂了。
   * 用量的轻重已经由条长和百分比说清楚了，颜色不该再讲一遍别的。
   */
  const fillColor = (percent: number) => {
    const value = level(percent)
    return value === "danger" ? errColor() : value === "warn" ? warnColor() : okColor()
  }

  const toggle = () => {
    void setPrefs((draft) => {
      draft.open = !draft.open
    })
  }

  return (
    <Show when={slug()}>
      {/* 和「足迹」一致的左右留白：两个面板 prepend 到同一个侧栏，
          标题和内容都从同一列起笔，边框/分隔线也只铺在内容区里。 */}
      <box ref={attachPanel} flexDirection="column" paddingLeft={1} paddingRight={1}>
        <box flexDirection="row" height={1} gap={1}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            <text fg={accent()}>◆</text>
            <text fg={baseColor()}>
              <b>Go 用量</b>
            </text>
          </box>
          <box flexGrow={1} />
          <Show when={state()}>
            {/* 状态词和说明作为一组不参与收缩：宽度不够时宁可少显示说明，
                也不能让「接近上限」被挤掉一个字 */}
            <box flexDirection="row" gap={1} flexShrink={0}>
              <text fg={statusColor()}>
                <b>{overallLabel(state()!)}</b>
              </text>
              <Show when={summaryDetail()}>
                <text fg={mutedColor()}>{summaryDetail()}</text>
              </Show>
            </box>
          </Show>
        </box>

        {/* 圆角外框包住三个窗口（左右各留 1 列内边距，不让文字贴边）。
            框内可用宽 = 根内容宽 - 4（左右边框 + 左右内边距）。 */}
        <box
          flexDirection="column"
          border={["top", "right", "bottom", "left"]}
          borderStyle="rounded"
          borderColor={lineColor()}
          paddingLeft={1}
          paddingRight={1}
        >
          <Show when={meters()}>
            <For each={WINDOWS}>
              {(key) => {
                const meter = () => meters()![key] as Meter
                const bar = createMemo(() => barFill(meter().percent, cells()))
                // solid 是纯整格部分，半格那一列单独用 ▐ 画，两者相加才是 filled
                const solid = createMemo(() => bar().filled - (bar().halfAt >= 0 ? 1 : 0))
                const blank = createMemo(() => Math.max(0, cells() - bar().filled))
                const fill = createMemo(() => fillColor(meter().percent))
                const isTight = createMemo(() => tight()?.key === key)
                // 标签颜色跟该窗口自己的等级走：越过 75% / 90% 但不最紧的窗口（比如 5h 76% 而 week 80%），
                // 进度条已经是警告 / 危险色，标签也必须同色，否则同一行里条和标签各说各的。
                // 加粗只留给最紧窗口当标记（正常状态下它仍是唯一被点亮的绿标签）。
                const hot = createMemo(() => isTight() || level(meter().percent) !== "ok")
                // 右对齐后三条的进度条起点在同一条竖线上；末尾的空格把标签和条隔开。
                const label = () => LABELS[key].padStart(LABEL_WIDTH - 1) + " "

                return (
                  <box flexDirection="row" height={1}>
                    {/* 标签颜色 = 自身等级（越阈值）或最紧窗口的状态色；只有最紧窗口加粗 */}
                    <text fg={hot() ? fill() : mutedColor()}>
                      {isTight() ? <b>{label()}</b> : label()}
                    </text>

                    <box ref={attachTrack} flexDirection="row" flexGrow={1} height={1}>
                      {/* 线条式进度条：实心粗线（━）表示已用，半格用左半段线（╸）收尾，
                          空余部分用细线（─）当轨道。粗细对比让读数更轻快，不再是整块色块。 */}
                      <Show when={solid() > 0}>
                        <text fg={fill()}>{"━".repeat(solid())}</text>
                      </Show>
                      <Show when={bar().halfAt >= 0}>
                        <text fg={fill()}>{"╸"}</text>
                      </Show>
                      <Show when={blank() > 0}>
                        <text fg={trackFill()}>{"─".repeat(blank())}</text>
                      </Show>
                    </box>

                    {/* 读数与条之间空 1 列，三行数字右对齐 */}
                    <text fg={baseColor()}>{` ${formatPercent(meter().percent).padStart(PERCENT_WIDTH)}`}</text>
                    <Show when={budget().withReset}>
                      <text fg={mutedColor()}>{` ${formatReset(meter().resetsAt, now()).padStart(RESET_WIDTH)}`}</text>
                    </Show>
                  </box>
                )
              }}
            </For>
          </Show>

          <Show when={!meters() && !error()}>
            <text fg={mutedColor()}>读取中…</text>
          </Show>

          <Show when={!meters() && error()}>
            <text fg={errColor()}>{`! ${error()}`}</text>
          </Show>
        </box>

        <Show when={perModel().length > 0}>
          {/* 圆角框的底边已经起分隔作用，这里不再叠一条横线；只留 1 行呼吸空间 */}
          <box flexDirection="row" height={1} gap={1} marginTop={1} onMouseDown={toggle}>
            <text fg={mutedColor()}>{prefs.open ? "▼" : "▶"}</text>
            <text fg={baseColor()}>
              <b>模型 · 5h 消耗</b>
            </text>
            <text fg={mutedColor()}>{`(${perModel().length})`}</text>
          </box>
          <Show when={prefs.open}>
            <For each={perModel()}>
              {(row) => {
                const isCurrent = () => row.model === slug()
                // 名称区 = 面板内容宽 - 9 列金额。名称自身有 2 列缩进，
                // 再留 1 列余量，长模型名截断而不是把金额挤到换行/裁掉。
                const nameLimit = () => Math.max(6, (panelCells() || 38) - 11 - 1)
                const nameText = () => `  ${fitModel(row.model, nameLimit())}`
                return (
                  <box flexDirection="row" height={1}>
                    <box flexGrow={1}>
                      <text fg={isCurrent() ? accent() : mutedColor()}>
                        {isCurrent() ? <b>{nameText()}</b> : nameText()}
                      </text>
                    </box>
                    {/* 金额是 4 位小数的细目，9 列足够，右对齐 */}
                    <text fg={isCurrent() ? accent() : mutedColor()}>{formatUsdFine(row.allowance).padStart(9)}</text>
                  </box>
                )
              }}
            </For>
            <text fg={mutedColor()}>{"  · 所有模型共享账户额度"}</text>
          </Show>
        </Show>

        <Show when={perModel().length === 0}>
          <text fg={mutedColor()}>账本为空，装插件后开始统计</text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-go-gauge",
  setup(context) {
    context.ui.slot({
      // prepend 而不是 append：放侧边栏最上面，不会因为下面 todo/context
      // 变多而被挤下去，位置固定。
      prepend: "sidebar.content",
      render: () => <Panel context={context} />,
    })
  },
})
