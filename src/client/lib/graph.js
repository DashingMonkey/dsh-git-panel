/** 历史图谱纯算法：VS Code 泳道模型（computeGraph / buildGraphRowPrimitives / getGraphWidth）与 %D refs 解析（parseRefs）。 */

// 泳道循环配色：每条泳道在创建时绑定固定颜色，随分支左移紧缩时保持原色不跳色
const LANE_COLORS = ['#00bcf2', '#2d8844', '#ec5a5a', '#b18e35', '#8f4b8f', '#4ec9b0', '#e2a33d', '#d16ba5']

// 图谱列布局常量：左缘 8px 保证 lane 0 的 HEAD 外环（含描边 5.9+0.7=6.6）不被视口裁切
const GRAPH_PAD_LEFT = 8
const GRAPH_LANE_STEP = 14
const GRAPH_PAD_RIGHT = 6
const getGraphWidth = (maxLane) => GRAPH_PAD_LEFT + (Math.max(0, maxLane) + 1) * GRAPH_LANE_STEP + GRAPH_PAD_RIGHT

/**
 * 基于 VS Code `scmHistory.ts` 泳道状态机计算逐行图谱快照：
 * - 每行拥有独立的 `inputSwimlanes` / `outputSwimlanes`（元素为 `{ id, color }`），
 *   彻底避免全局 `laneSince`/`laneLast` 在复用列号时被覆写，从而消除无头分叉与底部倒钩；
 * - 命中当前提交时取最左泳道（`findIndex`），主干稳定停留在左侧，右侧同目标泳道
 *   在到达公共祖先提交行时再弯入节点圆点（`mergesIn`），其余右侧泳道向左紧缩并保留自身颜色（`through`）；
 * - 即使遇到无父提交的根提交（`parents.length === 0`，如「全部」视图里的孤立分支），
 *   也照常保留并左移其他活跃泳道（补齐 VS Code 原版 `if (parentIds.length > 0)` 的边界缺口）。
 */
function computeGraph(entries) {
  const list = Array.isArray(entries) ? entries : []
  let colorIndex = -1
  const nextColor = (...avoid) => {
    for (let step = 0; step < LANE_COLORS.length; step++) {
      colorIndex = (colorIndex + 1) % LANE_COLORS.length
      const c = LANE_COLORS[colorIndex]
      if (avoid.indexOf(c) < 0) return c
    }
    return LANE_COLORS[colorIndex]
  }

  let prevOutput = []
  let maxCols = 1
  const rows = new Array(list.length)

  for (let i = 0; i < list.length; i++) {
    const e = list[i] || {}
    const hash = e.hash ? String(e.hash) : ''
    const rawParents = Array.isArray(e.parents) ? e.parents : []
    const parents = []
    for (let k = 0; k < rawParents.length; k++) {
      const p = rawParents[k]
      if (p && p !== hash && parents.indexOf(p) < 0) parents.push(p)
    }

    const inputSwimlanes = prevOutput
    const inputIndex = hash ? inputSwimlanes.findIndex((n) => n.id === hash) : -1
    const circleIndex = inputIndex !== -1 ? inputIndex : inputSwimlanes.length
    const hasIncoming = inputIndex !== -1
    const hasOutgoing = parents.length > 0

    const outputSwimlanes = []
    const mergesIn = []
    const through = []
    const forksOut = []
    let firstParentAdded = false
    let firstParentColor = ''

    // 1) 从左到右扫描入行泳道：
    //    - 首个命中当前提交的泳道（j === circleIndex）：若有父提交则原地替换为第一父提交（直下），否则在根提交处终止；
    //    - 其余命中当前提交的泳道（j > circleIndex）：在本行弯入节点圆点后结束（mergesIn）；
    //    - 未命中的泳道：原色透传到 outputSwimlanes（若左侧有泳道结束则自然左移紧缩）。
    for (let j = 0; j < inputSwimlanes.length; j++) {
      const node = inputSwimlanes[j]
      if (hash && node.id === hash) {
        if (j === circleIndex) {
          if (hasOutgoing) {
            firstParentColor = node.color
            outputSwimlanes.push({ id: parents[0], color: node.color })
            firstParentAdded = true
          }
        } else {
          mergesIn.push({ from: j, color: node.color })
        }
      } else {
        const to = outputSwimlanes.length
        outputSwimlanes.push({ id: node.id, color: node.color })
        through.push({ from: j, to, color: node.color })
      }
    }

    // 2) 追加尚未入列的第一父提交（新分支尖端）与其余父提交（合并分叉）
    const startP = firstParentAdded ? 1 : 0
    for (let p = startP; p < parents.length; p++) {
      const ph = parents[p]
      let color = ''
      if (p > 0) {
        // 次父提交若已有活跃泳道，沿用该泳道配色，视觉上表明汇向同一目标链
        const existing = outputSwimlanes.find((n) => n.id === ph)
        if (existing) color = existing.color
      }
      if (!color) {
        const leftColor = outputSwimlanes.length > 0 ? outputSwimlanes[outputSwimlanes.length - 1].color : ''
        color = p === 0 ? nextColor(leftColor) : nextColor(firstParentColor, leftColor)
      }
      const to = outputSwimlanes.length
      outputSwimlanes.push({ id: ph, color })
      if (p === 0) {
        firstParentColor = color
      } else {
        forksOut.push({ to, color })
      }
    }

    // 节点圆点配色：有第一父提交时与下延主干一致；否则有入边取入边色；孤立单提交分配新色
    const circleColor = firstParentColor ||
      (hasIncoming ? inputSwimlanes[inputIndex].color : nextColor(inputSwimlanes.length > 0 ? inputSwimlanes[inputSwimlanes.length - 1].color : ''))
    const incomingColor = hasIncoming ? inputSwimlanes[inputIndex].color : circleColor

    const rowCols = Math.max(inputSwimlanes.length, outputSwimlanes.length, circleIndex + 1, 1)
    if (rowCols > maxCols) maxCols = rowCols

    rows[i] = {
      lane: circleIndex,
      color: circleColor,
      hasIncoming,
      incomingColor,
      hasOutgoing,
      mergesIn,
      through,
      forksOut,
      inputSwimlanes,
      outputSwimlanes
    }
    prevOutput = outputSwimlanes
  }

  // maxLane 不设上限：向下滚动追加数据出现更多泳道时，统一图形列宽随之动态增长
  return { rows, maxLane: Math.max(0, maxCols - 1) }
}

/**
 * 将单行图谱快照转为 SVG 图元描述（VS Code 圆角折线轨道 + Collate 展开行首行弯曲/底部竖直延展）：
 * - 所有转弯（左移紧缩、汇入、分叉）均在首行 `rowH` 内完成，展开文件列表（`renderH > rowH`）时
 *   只在弯后竖直延伸至 `renderH + 1`，动效全程曲线不变形、不断线；
 * - 若同一行同时存在汇入（`mergesIn`）与分叉（`forksOut`），水平段在圆心上下各错开 2px，
 *   避免两条不同颜色的横线重叠遮挡；
 * - 根提交行（`!hasOutgoing`）若有右侧泳道向左紧缩，折线弯点下移至 `rowH - 4`（圆点下方留白处），
 *   避免穿贴在根提交圆点边缘造成误连接错觉。
 */
function buildGraphRowPrimitives(row, rowH, renderH, opts) {
  const padLeft = (opts && opts.padLeft != null) ? opts.padLeft : GRAPH_PAD_LEFT
  const laneStep = (opts && opts.laneStep != null) ? opts.laneStep : GRAPH_LANE_STEP
  const X = (l) => padLeft + l * laneStep
  const mid = rowH / 2
  const top = -1
  const bot = renderH + 1
  const cx = X(row.lane)

  const hasBothJoinAndFork = row.mergesIn.length > 0 && row.forksOut.length > 0
  const rCurve = hasBothJoinAndFork ? 5 : 6
  const yJoin = hasBothJoinAndFork ? mid - 2 : mid
  const yFork = hasBothJoinAndFork ? mid + 2 : mid
  const rShift = row.hasOutgoing ? 5 : 4
  const yShift = row.hasOutgoing ? mid : rowH - rShift

  const items = []

  // 1) 透传泳道（直竖线 / 左移圆角折线）
  for (let i = 0; i < row.through.length; i++) {
    const t = row.through[i]
    const x1 = X(t.from)
    if (t.from === t.to) {
      items.push({ kind: 'line', key: 'tv-' + i, x1, y1: top, x2: x1, y2: bot, color: t.color })
    } else {
      const x2 = X(t.to)
      const d =
        'M ' + x1 + ' ' + top +
        ' V ' + (yShift - rShift) +
        ' A ' + rShift + ' ' + rShift + ' 0 0 1 ' + (x1 - rShift) + ' ' + yShift +
        ' H ' + (x2 + rShift) +
        ' A ' + rShift + ' ' + rShift + ' 0 0 0 ' + x2 + ' ' + (yShift + rShift) +
        ' V ' + bot
      items.push({ kind: 'path', key: 'ts-' + i, d, color: t.color })
    }
  }

  // 2) 右侧汇入当前提交节点的泳道（从行顶弯入节点）
  for (let i = 0; i < row.mergesIn.length; i++) {
    const m = row.mergesIn[i]
    const x1 = X(m.from)
    const d =
      'M ' + x1 + ' ' + top +
      ' V ' + (yJoin - rCurve) +
      ' A ' + rCurve + ' ' + rCurve + ' 0 0 1 ' + (x1 - rCurve) + ' ' + yJoin +
      ' H ' + cx
    items.push({ kind: 'path', key: 'mi-' + i, d, color: m.color })
  }

  // 3) 当前提交节点分出的次父提交泳道（从节点水平右出、圆角转竖直至行底）
  for (let i = 0; i < row.forksOut.length; i++) {
    const f = row.forksOut[i]
    const x2 = X(f.to)
    const d =
      'M ' + cx + ' ' + yFork +
      ' H ' + (x2 - rCurve) +
      ' A ' + rCurve + ' ' + rCurve + ' 0 0 1 ' + x2 + ' ' + (yFork + rCurve) +
      ' V ' + bot
    items.push({ kind: 'path', key: 'fo-' + i, d, color: f.color })
  }

  // 4) 当前提交节点自身的上下竖干（无入边不画上截，无父提交不画下截）
  if (row.hasIncoming && row.hasOutgoing && row.incomingColor === row.color) {
    items.push({ kind: 'line', key: 'nv', x1: cx, y1: top, x2: cx, y2: bot, color: row.color })
  } else {
    if (row.hasIncoming) items.push({ kind: 'line', key: 'nt', x1: cx, y1: top, x2: cx, y2: mid, color: row.incomingColor })
    if (row.hasOutgoing) items.push({ kind: 'line', key: 'nb', x1: cx, y1: mid, x2: cx, y2: bot, color: row.color })
  }

  return { items, cx, cy: mid, color: row.color }
}

// 解析 %D refs 装饰：区分当前分支/本地分支/远程分支/tag；origin/HEAD 为符号引用，始终隐藏。
// host 以 --decorate=full 输出完整 refname（refs/heads/、refs/remotes/、refs/tags/），
// 必须按前缀分类——本地分支名可以含 '/'（如 backup/pre-msg-rewrite），
// 「名字带斜杠 = 远程分支」的启发式会把它误判成远程分支（与 VS Code _resolveHistoryItemRefs 同策略）。
// 兼容旧短名格式（无 refs/ 前缀）：tag: 前缀之外仍按带斜杠启发式兜底。
function parseRefs(refsStr) {
  const out = { current: '', branches: [], remotes: [], tags: [] }
  const push = (kind, n) => { if (n && out[kind].indexOf(n) < 0) out[kind].push(n) }
  String(refsStr || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((r) => {
    const m = r.match(/^HEAD -> (.+)$/)
    const name = m ? m[1] : r
    if (name === 'HEAD' || name === 'origin/HEAD' || name === 'refs/remotes/origin/HEAD') return
    if (name.lastIndexOf('tag: ', 0) === 0) { push('tags', name.slice(5).replace(/^refs\/tags\//, '')); return }
    if (name.lastIndexOf('refs/heads/', 0) === 0) {
      if (m) out.current = name.slice(11)
      else push('branches', name.slice(11))
      return
    }
    if (name.lastIndexOf('refs/remotes/', 0) === 0) { push('remotes', name.slice(13)); return }
    if (name.lastIndexOf('refs/tags/', 0) === 0) { push('tags', name.slice(10)); return }
    // 旧短名格式兜底
    if (m) { out.current = name; return }
    if (name.indexOf('/') >= 0) push('remotes', name)
    else push('branches', name)
  })
  return out
}
export { computeGraph, buildGraphRowPrimitives, getGraphWidth, parseRefs }
