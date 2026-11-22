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
const BAR_MIN_CELLS = 10
/**
 * 标签列宽：1 列给最紧窗口的 > 标记，5 列够 month，再留 1 列空格。
 *
 * 之前给的是 6，month 行正好被填满，标签和条之间没有间隔，
 * 三行里就它看着粘在一起。
 */
const LABEL_WIDTH = 7
/** 百分比列宽：45.8% 占 5 字符，100.0% 占 6 字符。 */
const PERCENT_WIDTH = 6
/** 倒计时列宽：9d18h 最长 6 字符，含前置空格。 */
const RESET_WIDTH = 7
/**
 * 内层至少要这么宽才同时放百分比和倒计时两列。
 *
 * 数字列共 13 列、标签 7 列，29 列时轨道还剩 9 格；再窄就宁可丢倒计时，
 * 也不能让轨道缩到几格——那等于把精度扔掉。
 */
const NEED_FULL = 29
/** 内层宽到这个数字，右上角才追加剩余额度。 */
const NEED_MONEY = 34
/** 持久化 key，和插件 id 一致，换插件时不会串。 */
const STORAGE_KEY = "opencode-go-gauge"

const LABELS: Record<Window, string> = {
  rolling: "5h",
  weekly: "week",
  monthly: "month",
}

const WINDOWS: Window[] = ["rolling", "weekly", "monthly"]

/**
 * 虚线边框字符集。
 *
 * OpenTUI 的 BorderStyle 只有 single/double/rounded/heavy，没有 dashed。
 * 但 Box 支持 customBorderChars，把 horizontal 换成 "-" 就能得到虚线，
 * 而且宽度由容器决定，自适应铺满，不用手数格子。
 */
const DASHED = {
  topLeft: " ",
  topRight: " ",
  bottomLeft: " ",
  bottomRight: " ",
  horizontal: "-",
  vertical: " ",
  topT: " ",
  bottomT: " ",
  leftT: " ",
  rightT: " ",
  cross: " ",
}

/** ▐ U+2590 RIGHT HALF BLOCK。EAW=N，稳定 1 列；八分位那排是 Ambiguous，不能用。 */
const HALF = "▐"

function Panel(props: { context: Context }) {
  // 颜色必须用 memo 包一层：主题切换时 context.theme 会变，
  // 直接写成 const 只会在组件初始化时算一次，之后永远停在旧主题上。
  const baseColor = createMemo(() => desaturateTo(props.context.theme.text.base, MAX_SAT, FALLBACK.text))
  const mutedColor = createMemo(() => desaturateTo(props.context.theme.text.muted, MAX_SAT, FALLBACK.muted))
  const faintColor = createMemo(() => desaturateTo(props.context.theme.text.faint, MAX_SAT, FALLBACK.border))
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
  const trackFill = createMemo(() => dimColor(faintColor(), 0.42))

  const [prefs, setPrefs] = props.context.storage.store(STORAGE_KEY, {
    initial: { open: true },
  })

  const [meters, setMeters] = createSignal<GoMeters | null>(null)
  const [entries, setEntries] = createSignal<Entry[]>([])
  const [error, setError] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  /** 面板自己的列数，由布局量出来。上一版就是没量这个，才要了 30 列数字把行撑爆。 */
  const [panelCells, setPanelCells] = createSignal(0)
  /** 轨道真实渲染出来的列数：量化分母必须用它，不能拿预算去推算，推高了照样裁切。 */
  const [trackCells, setTrackCells] = createSignal(0)

  /** 固定列预算：标签 + 百分比（+ 倒计时，取决于内层宽度）。 */
  const budget = createMemo(() => {
    const total = panelCells()
    const withReset = total === 0 || total >= NEED_FULL
    return { total, withReset }
  })

  const cells = createMemo(() => Math.max(1, trackCells() || BAR_MIN_CELLS))

  let alive = true

  const attach = (read: (el: BoxRenderable) => number, write: (n: number) => void) => (el: BoxRenderable) => {
    const sync = () => write(read(el))
    sync()
    el.onSizeChange = sync
  }

  const attachPanel = attach((el) => el.width, setPanelCells)
  const attachTrack = attach((el) => el.width, setTrackCells)

  const load = async () => {
    // 账本和接口是两条独立的数据源，账本读失败不该拖垮配额显示
    setEntries(readLedger())

    // 先试宿主自带的接口：有 Console 登录态时它能直接给 go 字段。
    // 本机只有 API key，这个分支通常拿不到，所以下面还有一条 API 兜底。
    try {
      const res = await props.context.client.experimental.usage.limits()
      const go = res.data?.go
      if (go) {
        if (!alive) return
        setMeters({
          rolling: { percent: go.rolling.percent, limited: go.rolling.limited, resetsAt: go.rolling.resetsAt },
          weekly: { percent: go.weekly.percent, limited: go.weekly.limited, resetsAt: go.weekly.resetsAt },
          monthly: { percent: go.monthly.percent, limited: go.monthly.limited, resetsAt: go.monthly.resetsAt },
        })
        setError(null)
        return
      }
    } catch {
      /* 宿主接口不可用时静默降级，错误交给下面那条路报 */
    }

    const result = await fetchGoMeters()
    if (!alive) return
    if (result.kind === "ok") {
      setMeters(result.meters)
      setError(null)
      return
    }
    setError(result.message)
  }

  void load()
  const poll = setInterval(load, POLL_MS)
  const clock = setInterval(() => setNow(Date.now()), CLOCK_MS)
  onCleanup(() => {
    alive = false
    clearInterval(poll)
    clearInterval(clock)
  })

  // 当前模型，响应式：切到非 Go 模型时整块隐藏
  const current = createMemo(() => props.context.ui.model.current())
  const slug = createMemo(() => modelSlug(current()?.providerID, current()?.modelID))

  const state = createMemo(() => (meters() ? overall(meters()!) : null))
  const tight = createMemo(() => (meters() ? tightest(meters()!) : null))

  /**
   * 右上角汇总。
   *
   * 正常态就只写「正常」两个字：剩下多少美元是三个窗口里最紧那个的属性，
   * 挂在状态词后面既不说明是谁的额度，也不值得占宽度。
   * 只有真的接近上限/即将限流时，才值得花字说清是哪个窗口、还剩多少——
   * 那才是决定「要不要收着点」的数字。中点也只在「状态 + 原因」两段之间出现。
   */
  const summary = createMemo(() => {
    const value = state()
    const found = meters()
    if (!value || !found) return ""
    const label = overallLabel(value)
    if (value === "ok") return label
    if (panelCells() < NEED_MONEY) return label
    const top = tightest(found)
    const left = remainingUsd(top.meter, top.key)
    if (left === null) return label
    return `${label} · ${LABELS[top.key]} 还剩 $${left.toFixed(2)}`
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
      <box flexDirection="column">
        <box flexDirection="row" height={1}>
          <box flexGrow={1}>
            <text fg={baseColor()}>
              <b>Go 用量</b>
            </text>
          </box>
          <Show when={summary()}>
            <text fg={statusColor()}>{summary()}</text>
          </Show>
        </box>

        {/* 圆角外框。终端里 rounded 的四个角（╭╮╰╯）画在上下边框行上，
            所以这个框比它包的内容多两行、左右各多一列。attachPanel 挂在框内的
            容器上，量到的是真正可用的列数，不用再手动扣边框。 */}
        <box
          flexDirection="column"
          border={["top", "right", "bottom", "left"]}
          borderStyle="rounded"
          borderColor={faintColor()}
        >
          <box ref={attachPanel} flexDirection="column">
            <Show when={meters()}>
              <For each={WINDOWS}>
                {(key) => {
                  const meter = () => meters()![key] as Meter
                  const bar = createMemo(() => barFill(meter().percent, cells()))
                  // solid 是纯整格部分，半格那一列单独用 ▐ 画，两者相加才是 filled
                  // solid 是纯整格部分，半格那一列单独用 ▐ 画，两者相加才是 filled
                  const solid = createMemo(() => bar().filled - (bar().halfAt >= 0 ? 1 : 0))
                  const blank = createMemo(() => Math.max(0, cells() - bar().filled))
                  const fill = createMemo(() => fillColor(meter().percent))
                  const isTight = createMemo(() => tight()?.key === key)

                  return (
                    <box flexDirection="row" height={1}>
                      {/* 最紧的那个窗口用行首一个 ASCII 尖括号标出来，
                          比在右上角再写一遍窗口名便宜，也不额外占列 */}
                      <text fg={mutedColor()}>
                        {(isTight() ? ">" : " ").padEnd(1) + LABELS[key].padEnd(LABEL_WIDTH - 1)}
                      </text>

                      <box ref={attachTrack} flexDirection="row" flexGrow={1} height={1}>
                        <Show when={solid() > 0}>
                          <box width={solid()} height={1} backgroundColor={fill()} />
                        </Show>
                        <Show when={bar().halfAt >= 0}>
                          {/* ▐ 的左半属于填充、右半属于轨道 */}
                          <text fg={trackFill()} bg={fill()}>
                            {HALF}
                          </text>
                        </Show>
                        <Show when={blank() > 0}>
                          <box width={blank()} height={1} backgroundColor={trackFill()} />
                        </Show>
                      </box>

                      <text fg={baseColor()}>{formatPercent(meter().percent).padStart(PERCENT_WIDTH)}</text>
                      <Show when={budget().withReset}>
                        <text fg={faintColor()}>{formatReset(meter().resetsAt, now()).padStart(RESET_WIDTH)}</text>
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
        </box>

        <Show when={perModel().length > 0}>
          {/* 只用上边框，字符换成 "-"，宽度跟随容器自适应 */}
          <box height={1} border={["top"]} borderColor={faintColor()} customBorderChars={DASHED} />
          <box onMouseDown={toggle}>
            <text fg={baseColor()}>
              <b>{`${prefs.open ? "▼" : "▶"} 模型 · 5h 消耗 (${perModel().length})`}</b>
            </text>
          </box>
          <Show when={prefs.open}>
            <For each={perModel()}>
              {(row) => (
                <box flexDirection="row" height={1}>
                  <box flexGrow={1}>
                    <text fg={row.model === slug() ? accent() : mutedColor()}>{`  ${row.model}`}</text>
                  </box>
                  {/* 金额是 4 位小数的细目，9 列足够，不再跟上面的列抢宽度 */}
                  <text fg={row.model === slug() ? accent() : mutedColor()}>
                    {formatUsdFine(row.allowance).padStart(9)}
                  </text>
                </box>
              )}
            </For>
            <text fg={faintColor()}>· 所有模型共享账户额度</text>
          </Show>
        </Show>

        <Show when={perModel().length === 0}>
          <text fg={faintColor()}>账本为空，装插件后开始统计</text>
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
