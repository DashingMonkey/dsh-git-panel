/**
 * 行为回归：历史图谱泳道算法与 SVG 图元连续性守卫（src/client/lib/graph.js）。
 *
 * 动机：旧实现用全局可变 `laneSince`/`laneLast` 在渲染期反推连线方向，lane 一旦被回收复用
 * 就会覆写历史行记录，产生三类肉眼可见的错图：
 *   1) Merge 行上方伸出「无头分叉」（本该跳过竖线的分叉列没被跳过）；
 *   2) 汇合行底部多出竖线 + 尖锐 V 形倒钩（`laneLast[m] === i` 失效后错画成下行曲线）；
 *   3) 顶部 HEAD / 分支尖端向上冒出无头竖线（`y1` 硬编码 `-1`）；
 *   外加同行「先汇合又分叉」key 冲突与汇合时主干漂到右侧列。
 *
 * 改用 VS Code 逐行泳道快照模型（`inputSwimlanes` → `outputSwimlanes`，每条泳道自带 `{ id, color }`）
 * 融合 Collate 展开行首行弯曲 + 底部竖直延展后，本测试用**几何不变量**把整条链路钉死：
 *   - 相邻两行的底端出口集合 `Bottom(i)` 与顶端入口集合 `Top(i+1)` 作为 `(x, color)` 多重集**完全一致**
 *     （任何无头分叉、断头竖线、错向倒钩、左移跳色都会立刻触发断言失败）；
 *   - 覆盖真实截图复现拓扑、连续 30 次合并复用、多分支左移保色、同行汇合+分叉错层、
 *     孤立分支根提交（补齐 VS Code 原版漏拷贝活跃泳道的坑）、章鱼合并、交叉合并、
 *     展开行保形、随机复杂 DAG 模糊测试、本仓库真实 `git log` 及构建产物接线检查。
 *
 * npm test 一部分；非 0 退出 = 失败。
 */
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeGraph, buildGraphRowPrimitives, getGraphWidth, parseRefs } from '../src/client/lib/graph.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROWH = 26

const results = []
const scenario = (name, run) => {
  const checks = run()
  const failed = checks.filter((c) => !c.ok)
  results.push({ name, failed })
  console.log((failed.length ? '✗ ' : '✓ ') + name + (failed.length ? '\n    ' + failed.map((f) => f.msg).join('\n    ') : ''))
}
const eq = (actual, expected, msg) => ({
  ok: actual === expected,
  msg: msg + `（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`
})
const assert = (cond, msg) => ({ ok: !!cond, msg })

/**
 * 解析单行 SVG path/line 的上下边界触点，检查全图几何连续性与无头分叉不变量：
 *   - 顶部触点：`y === -1`
 *   - 底部触点：`y === renderH + 1`
 */
function extractBoundaryEndpoints(geom, rowH, renderH) {
  const top = []
  const bottom = []
  const errors = []
  const keys = new Set()
  const botY = renderH + 1

  for (const it of geom.items) {
    if (keys.has(it.key)) errors.push(`重复 SVG key: ${it.key}`)
    keys.add(it.key)

    if (it.kind === 'line') {
      if (![it.x1, it.y1, it.x2, it.y2].every(Number.isFinite)) errors.push(`line 含非法数值: ${it.key}`)
      if (it.y1 === -1) top.push(`${it.x1}|${it.color}`)
      if (it.y2 === botY) bottom.push(`${it.x2}|${it.color}`)
    } else if (it.kind === 'path') {
      const tokens = it.d.trim().split(/\s+/)
      let cx = NaN
      let cy = NaN
      let idx = 0
      while (idx < tokens.length) {
        const cmd = tokens[idx++]
        if (cmd === 'M') {
          cx = Number(tokens[idx++])
          cy = Number(tokens[idx++])
          if (cy === -1) top.push(`${cx}|${it.color}`)
        } else if (cmd === 'V') {
          cy = Number(tokens[idx++])
        } else if (cmd === 'H') {
          cx = Number(tokens[idx++])
        } else if (cmd === 'A') {
          const rx = Number(tokens[idx++])
          const ry = Number(tokens[idx++])
          idx += 3 // xAxisRotation, largeArcFlag, sweepFlag
          cx = Number(tokens[idx++])
          cy = Number(tokens[idx++])
          if (!(rx > 0 && ry > 0)) errors.push(`path 圆弧半径非正: ${it.d}`)
          // 所有圆弧弯曲必须在首行 rowH 高度内完成（展开行不变形）
          if (cy > rowH + 0.01) errors.push(`path 圆弧越出首行 rowH=${rowH}: ${it.d}`)
        } else {
          errors.push(`未知 path 命令 ${cmd}: ${it.d}`)
          break
        }
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) errors.push(`path 坐标非法: ${it.d}`)
      }
      if (cy === botY) bottom.push(`${cx}|${it.color}`)
    }
  }

  top.sort()
  bottom.sort()
  return { top, bottom, errors }
}

function verifyGraphInvariants(entries, label, expandedHeights = {}) {
  const graph = computeGraph(entries)
  const checks = [
    eq(graph.rows.length, entries.length, `${label}: 行数匹配`)
  ]
  if (entries.length === 0) return { graph, checks }

  const rowEnds = []
  for (let i = 0; i < graph.rows.length; i++) {
    const row = graph.rows[i]
    const renderH = expandedHeights[i] || ROWH
    const geom = buildGraphRowPrimitives(row, ROWH, renderH)
    const end = extractBoundaryEndpoints(geom, ROWH, renderH)
    rowEnds.push(end)

    if (end.errors.length > 0) {
      checks.push(assert(false, `${label} 第 ${i} 行图元异常: ${end.errors.join('; ')}`))
    }
    // 顶部提交 / 新分支尖端（!hasIncoming）的本列绝不能出现向上伸出的无头竖线
    if (!row.hasIncoming) {
      const hasTopAtNode = end.top.some((t) => Number(t.split('|')[0]) === geom.cx)
      if (hasTopAtNode) {
        checks.push(assert(false, `${label} 第 ${i} 行无入边却在节点列 x=${geom.cx} 出现顶部无头竖线`))
      }
    }
    // 根提交（!hasOutgoing）不能画从圆心向下的竖干
    if (!row.hasOutgoing) {
      const hasNodeBottomStem = geom.items.some((it) => it.kind === 'line' && (it.key === 'nb' || it.key === 'nv'))
      if (hasNodeBottomStem) {
        checks.push(assert(false, `${label} 第 ${i} 行无父提交却画了向下竖干`))
      }
    }
  }

  // 第 0 行顶端必须完全清空（HEAD 上方绝不能冒出竖线）
  checks.push(eq(rowEnds[0].top.length, 0, `${label}: 第 0 行顶端触点必须为 0（无 HEAD 顶部无头竖线）`))

  // 相邻行首尾严格一一对应（x 坐标与颜色同时一致）
  let mismatch = ''
  for (let i = 0; i < rowEnds.length - 1; i++) {
    const a = rowEnds[i].bottom.join(',')
    const b = rowEnds[i + 1].top.join(',')
    if (a !== b) {
      mismatch = `第 ${i} 行底端 [${a}] ≠ 第 ${i + 1} 行顶端 [${b}]`
      break
    }
  }
  checks.push(assert(!mismatch, `${label}: 相邻行端点与配色连续（${mismatch || 'ok'}）`))

  return { graph, checks }
}

const mk = (hash, parents = [], refs = '') => ({ hash, parents, refs, subject: hash })

// 1) 复现用户截图的精确拓扑（含多次合并与 lane 复用）
scenario('1 复现截图拓扑：无头分叉/倒钩/HEAD 上截/主干漂移全部消除', () => {
  const entries = [
    mk('c0', ['c1'], 'HEAD -> refs/heads/main'),
    mk('c1', ['c2']),
    mk('c2', ['c4', 'c3']),   // Merge #1：分出侧支 c3
    mk('c3', ['c5']),         // 侧支提交（topo-order 排在主干 c4 之前）
    mk('c4', ['c5']),         // 主干提交
    mk('c5', ['c6']),         // Merge #1 汇合基点：主干必须留在 col 0
    mk('c6', ['c7']),
    mk('c7', ['c8']),
    mk('c8', ['c9']),
    mk('c9', ['c10']),
    mk('c10', ['c12', 'c11']), // Merge #2：分出侧支 c11
    mk('c11', ['c13', 'c14']), // Merge #3：侧支内再分出 c14
    mk('c14', ['c15']),
    mk('c13', ['c15']),
    mk('c15', ['c16']),        // c13/c14 汇合
    mk('c12', ['c16']),
    mk('c16', [])              // 根提交
  ]
  const { graph, checks } = verifyGraphInvariants(entries, 'screenshot')
  // 检查核心修复点：
  checks.push(eq(graph.rows[0].hasIncoming, false, 'HEAD 第 0 行无上方入边'))
  checks.push(eq(graph.rows[2].lane, 0, 'Merge #1 在 col 0'))
  checks.push(eq(graph.rows[2].forksOut.length, 1, 'Merge #1 分出 1 条侧支'))
  checks.push(eq(graph.rows[2].forksOut[0].to, 1, 'Merge #1 侧支落在 col 1'))
  checks.push(eq(graph.rows[2].through.length, 0, 'Merge #1 不应有 col 1 竖直透传线（杜绝无头分叉）'))
  checks.push(eq(graph.rows[5].lane, 0, '汇合基点 c5 主干稳在 col 0（不右漂到 col 1）'))
  checks.push(eq(graph.rows[5].mergesIn.length, 1, '汇合基点 c5 有 1 条右侧汇入曲线（不画成下行倒钩）'))
  checks.push(eq(graph.rows[5].mergesIn[0].from, 1, '汇合基点 c5 从 col 1 弯入 col 0'))
  checks.push(eq(graph.rows[6].lane, 0, '汇合后单线 c6 留在 col 0'))
  checks.push(eq(graph.rows[9].lane, 0, '汇合后单线 c9 留在 col 0'))
  checks.push(eq(graph.rows[10].lane, 0, 'Merge #2 在 col 0（不再向左长分叉）'))
  checks.push(eq(graph.rows[10].forksOut[0].to, 1, 'Merge #2 向右分出 col 1'))
  return checks
})

// 2) 连续 30 次合并复用泳道（旧实现除最后一次外全错）
scenario('2 连续 30 次合并与汇合：每次复用都零无头分叉且主干稳居 col 0', () => {
  const entries = []
  let prev = 'm0'
  for (let k = 0; k < 30; k++) {
    const m = prev
    const a = `a${k}`
    const b = `b${k}`
    const next = `m${k + 1}`
    entries.push(mk(m, [a, b]))
    // 交替改变 topo-order（有时侧支在前，有时主干在前）
    if (k % 2 === 0) {
      entries.push(mk(b, [next]))
      entries.push(mk(a, [next]))
    } else {
      entries.push(mk(a, [next]))
      entries.push(mk(b, [next]))
    }
    prev = next
  }
  entries.push(mk(prev, []))

  const { graph, checks } = verifyGraphInvariants(entries, '30-merges')
  for (let k = 0; k < 30; k++) {
    const mergeRow = graph.rows[k * 3]
    const joinRow = graph.rows[(k + 1) * 3]
    if (mergeRow.lane !== 0 || mergeRow.forksOut.length !== 1) {
      checks.push(assert(false, `第 ${k} 次合并行异常: lane=${mergeRow.lane}, forks=${mergeRow.forksOut.length}`))
      break
    }
    if (joinRow.lane !== 0 || joinRow.mergesIn.length !== 1) {
      checks.push(assert(false, `第 ${k} 次汇合行异常: lane=${joinRow.lane}, mergesIn=${joinRow.mergesIn.length}`))
      break
    }
    if (mergeRow.forksOut[0].color === mergeRow.color) {
      checks.push(assert(false, `第 ${k} 次合并分叉与主干撞色: ${mergeRow.color}`))
      break
    }
  }
  checks.push(eq(graph.maxLane, 1, '30 次串行合并最大列号始终为 1（无泳道泄漏）'))
  // 连续展开 10 条并行分叉（跨过 8 色调色板回绕）：每条新分叉既不与主干撞色，也不与紧邻左侧泳道撞色
  const wide = [mk('rootMerge', ['p0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10'])]
  for (let s = 10; s >= 1; s--) wide.push(mk(`s${s}`, ['end']))
  wide.push(mk('p0', ['end']), mk('end', []))
  const { graph: wg, checks: wc } = verifyGraphInvariants(wide, 'wide-avoid-color')
  checks.push(...wc)
  const outLanes = wg.rows[0].outputSwimlanes
  for (let idx = 1; idx < outLanes.length; idx++) {
    if (outLanes[idx].color === outLanes[0].color || outLanes[idx].color === outLanes[idx - 1].color) {
      checks.push(assert(false, `并行分叉 col ${idx} 与主干或紧邻左列撞色: ${outLanes[idx].color}`))
      break
    }
  }
  return checks
})

// 3) 多分支左移紧缩保色（吸收 VS Code 优于 Collate 的核心特性）
scenario('3 三分支并行时中间分支结束：右侧泳道左移紧缩且不跳色', () => {
  const entries = [
    mk('m0', ['m1', 'b0']),       // col 0: m1, col 1: b0
    mk('m1', ['m2', 'c0']),       // col 0: m2, col 1: b0, col 2: c0
    mk('b0', ['m2']),             // col 1 准备汇入 m2
    mk('m2', ['m3']),             // col 1 汇入 col 0，col 2 (c0) 必须向左紧缩到 col 1 且保原色！
    mk('c0', ['m3']),             // c0 在 col 1 继续用原色
    mk('m3', [])                  // 汇合到根
  ]
  const { graph, checks } = verifyGraphInvariants(entries, 'shift-color')
  const c0ColorAtFork = graph.rows[1].forksOut[0].color
  const shiftEdge = graph.rows[3].through.find((t) => t.from === 2 && t.to === 1)
  checks.push(assert(!!shiftEdge, 'm2 行存在 col 2 → col 1 的左移透传边'))
  checks.push(eq(shiftEdge && shiftEdge.color, c0ColorAtFork, '左移边保持 c0 原始颜色'))
  checks.push(eq(graph.rows[4].lane, 1, 'c0 在紧缩后的 col 1 绘制'))
  checks.push(eq(graph.rows[4].color, c0ColorAtFork, 'c0 节点颜色与左移前完全一致（无行边界跳色）'))
  return checks
})

// 4) 同行「先汇合又分叉」：入边/出边不互相覆盖、key 不冲突
scenario('4 同行先汇合又分叉：水平段错开 4px，入/出边完整保留', () => {
  const entries = [
    mk('top', ['a', 'b']),
    mk('a', ['mid']),
    mk('b', ['mid']),
    mk('mid', ['p0', 'p1']),  // 既是 a/b 的汇合基点，又是分出 p1 的 Merge 提交！
    mk('p1', ['root']),
    mk('p0', ['root']),
    mk('root', [])
  ]
  const { graph, checks } = verifyGraphInvariants(entries, 'join-and-fork')
  const midRow = graph.rows[3]
  checks.push(eq(midRow.lane, 0, 'mid 落在 col 0'))
  checks.push(eq(midRow.mergesIn.length, 1, 'mid 保留 1 条入边'))
  checks.push(eq(midRow.forksOut.length, 1, 'mid 保留 1 条出边'))
  const geom = buildGraphRowPrimitives(midRow, ROWH, ROWH)
  const mi = geom.items.find((it) => it.key === 'mi-0')
  const fo = geom.items.find((it) => it.key === 'fo-0')
  checks.push(assert(mi && mi.d.includes(' 11 H '), '入边水平段上错至 y=11'))
  checks.push(assert(fo && fo.d.includes(' 15 H '), '出边水平段下错至 y=15（与入边错开 4px）'))
  return checks
})

// 5) 孤立分支根提交（--all 视图，修复 VS Code 原版 `if (parentIds.length > 0)` 的坑）
scenario('5 孤立分支根提交：保留右侧活跃泳道并在圆点下方干净左移', () => {
  const entries = [
    mk('orphanTip', ['orphanRoot']),
    mk('mainTip', ['main1']),        // 新分支尖端（无上方入边）
    mk('orphanRoot', []),            // col 0 根提交，col 1 (main1) 必须保留并左移到 col 0！
    mk('main1', ['mainRoot']),
    mk('mainRoot', [])
  ]
  const { graph, checks } = verifyGraphInvariants(entries, 'orphan-root')
  checks.push(eq(graph.rows[1].hasIncoming, false, '第二分支尖端 mainTip 无上方入边'))
  checks.push(eq(graph.rows[2].hasOutgoing, false, 'orphanRoot 无下行主干'))
  checks.push(eq(graph.rows[2].outputSwimlanes.length, 1, 'orphanRoot 后仍保留 main1 活跃泳道'))
  checks.push(eq(graph.rows[2].outputSwimlanes[0].id, 'main1', '保留的是 main1'))
  checks.push(eq(graph.rows[3].lane, 0, 'main1 平滑紧缩至 col 0'))
  // 根提交行的左移弯点在 y=22（圆点下缘 y=17 之下留出 5px 空白，不贴圆点）
  const rootGeom = buildGraphRowPrimitives(graph.rows[2], ROWH, ROWH)
  const shiftPath = rootGeom.items.find((it) => it.key === 'ts-0')
  checks.push(assert(shiftPath && shiftPath.d.includes(' 22 H '), '根提交行左移折线在圆点下方 y=22 处转弯'))
  return checks
})

// 6) 章鱼合并（3 父）、交叉合并（次父已在活跃泳道）、单提交、空输入
scenario('6 章鱼合并、交叉合并、单提交与空输入边界', () => {
  const octo = [
    mk('octo', ['p0', 'p1', 'p2']),
    mk('p2', ['base']),
    mk('p1', ['base']),
    mk('p0', ['base']),
    mk('base', [])
  ]
  const { graph: og, checks } = verifyGraphInvariants(octo, 'octopus')
  checks.push(eq(og.rows[0].forksOut.length, 2, '章鱼合并分出 2 条次父曲线'))
  checks.push(eq(og.rows[4].mergesIn.length, 2, 'base 行汇入 2 条侧支'))

  // 交叉合并：b 的次父指向已在 col 0 挂起的 a
  const criss = [
    mk('m', ['a', 'b']),
    mk('b', ['c', 'a']),
    mk('a', ['d']),
    mk('c', ['d']),
    mk('d', [])
  ]
  const { graph: cg, checks: cc } = verifyGraphInvariants(criss, 'criss-cross')
  checks.push(...cc)
  // b 的次父 a 复用 col 0 已有泳道的颜色
  checks.push(eq(cg.rows[1].forksOut[0].color, cg.rows[0].outputSwimlanes[0].color, '交叉合并次父复用已有目标泳道配色'))

  // 单提交仓库
  const single = [mk('only', [], 'HEAD -> refs/heads/main')]
  const { graph: sg, checks: sc } = verifyGraphInvariants(single, 'single')
  checks.push(...sc)
  const sGeom = buildGraphRowPrimitives(sg.rows[0], ROWH, ROWH)
  checks.push(eq(sGeom.items.length, 0, '单提交仓库不画任何多余上下竖线'))

  // 空历史与空 hash 兜底行
  const empty = computeGraph([])
  checks.push(eq(empty.rows.length, 0, '空列表返回空 rows'))
  checks.push(eq(empty.maxLane, 0, '空列表 maxLane=0'))
  const fallback = [mk('h1', ['h2']), mk('', []), mk('h2', [])]
  checks.push(...verifyGraphInvariants(fallback, 'empty-hash').checks)
  return checks
})

// 7) 展开行保形测试（renderH = 242 >> ROWH = 26）
scenario('7 展开行（renderH=242）：曲线在首行 26px 内弯完、竖直延伸到底端不断线', () => {
  const entries = [
    mk('m0', ['m1', 'b0']),
    mk('m1', ['m2', 'c0']),
    mk('b0', ['m2']),
    mk('m2', ['m3']),
    mk('c0', ['m3']),
    mk('m3', [])
  ]
  // 分别把合并行(0)、左移汇合行(3)、普通分支行(4)展开到 242px
  const { checks } = verifyGraphInvariants(entries, 'expanded', { 0: 242, 3: 242, 4: 242 })
  return checks
})

// 8) 确定性随机复杂 DAG（180 提交，含多根/多尖端/章鱼合并/交叉合并）+ 本仓库真实 git log
scenario('8 复杂随机 DAG（180 提交）+ 本仓库真实 git log 全量不变量校验', () => {
  // 确定性 LCG 生成复杂有效 DAG（严格满足 topo-order：所有父提交索引 > 子提交索引）
  let seed = 0x5eed1234
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000 }
  const N = 180
  const dag = []
  for (let i = 0; i < N; i++) {
    const rem = N - 1 - i
    const parents = []
    if (rem > 0 && rand() > 0.04) {
      const pCount = rand() < 0.72 ? 1 : (rand() < 0.92 ? 2 : 3)
      for (let k = 0; k < pCount; k++) {
        const step = 1 + Math.floor(rand() * Math.min(rem, 12))
        const ph = 'n' + (i + step)
        if (parents.indexOf(ph) < 0) parents.push(ph)
      }
    }
    dag.push(mk('n' + i, parents))
  }
  const checks = [...verifyGraphInvariants(dag, 'fuzz-180').checks]

  // 本仓库真实 git log --all --topo-order（最多取 200 条，与前端分页大小一致）；
  // 在无 git 或无 .git 目录的受限沙箱 / 打包产物环境中优雅跳过该子检查，不阻塞纯算法测试
  let raw = null
  try {
    raw = execFileSync('git', ['log', '--all', '--topo-order', '--format=%H%x1f%P%x1f%D', '-n', '200'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (e) {
    console.log('    (跳过本仓库真实 git log 校验：当前环境不可用 git 或无 .git 目录)')
  }
  if (raw !== null) {
    const realEntries = raw.split('\n').filter(Boolean).map((line) => {
      const [hash, pStr, refs] = line.split('\u001f')
      return mk(hash, (pStr || '').split(' ').filter(Boolean), refs || '')
    })
    checks.push(assert(realEntries.length > 0, `读取到本仓库 ${realEntries.length} 条真实提交`))
    checks.push(...verifyGraphInvariants(realEntries, 'real-repo-log').checks)
  }
  // 顺手确认 parseRefs 未受回归影响
  const pr = parseRefs('HEAD -> refs/heads/feat/foo, refs/remotes/origin/main, tag: refs/tags/v1.0.0, refs/remotes/origin/HEAD')
  checks.push(eq(pr.current, 'feat/foo', 'parseRefs 保留本地含斜杠分支'))
  checks.push(eq(pr.remotes.join(','), 'origin/main', 'parseRefs 过滤 origin/HEAD'))
  checks.push(eq(pr.tags.join(','), 'v1.0.0', 'parseRefs 解析 tag'))
  return checks
})

// 9) 接线与构建产物守卫（防源码/产物漂移或旧字段残留）
scenario('9 GitGraphView 接线、布局宽度单一真相源与构建产物防漂移', () => {
  const graphSrc = readFileSync(join(ROOT, 'src/client/lib/graph.js'), 'utf8')
  const viewSrc = readFileSync(join(ROOT, 'src/client/components/GitGraphView.js'), 'utf8')
  const bundleSrc = readFileSync(join(ROOT, 'lib/client.js'), 'utf8')
  return [
    eq(getGraphWidth(0), 28, 'getGraphWidth(0) === 28'),
    eq(getGraphWidth(2), 56, 'getGraphWidth(2) === 56'),
    assert(!graphSrc.includes('laneColor'), 'graph.js 已清理未使用的 laneColor 导出'),
    assert(viewSrc.includes('buildGraphRowPrimitives'), 'GitGraphView 使用 buildGraphRowPrimitives'),
    assert(viewSrc.includes('getGraphWidth(maxLane)'), 'GitGraphView 通过 getGraphWidth 计算图谱列宽'),
    assert(!viewSrc.includes('laneSince'), 'GitGraphView 已移除旧字段 laneSince'),
    assert(!viewSrc.includes('laneLast'), 'GitGraphView 已移除旧字段 laneLast'),
    assert(!viewSrc.includes('rowMerge'), 'GitGraphView 已移除旧字段 rowMerge'),
    assert(!viewSrc.includes('rowActive'), 'GitGraphView 已移除旧字段 rowActive'),
    assert(bundleSrc.includes('buildGraphRowPrimitives'), 'lib/client.js 已打包新版图谱实现')
  ]
})

const failed = results.filter((r) => r.failed.length > 0)
console.log('\n' + (failed.length === 0
  ? `✓ 历史图谱泳道与 SVG 连续性回归：${results.length} 组全部通过`
  : `✗ 历史图谱泳道与 SVG 连续性回归：${failed.length}/${results.length} 组失败\n` + failed.map((f) => '  - ' + f.name + '\n    ' + f.failed.map((x) => x.msg).join('\n    ')).join('\n')))
process.exit(failed.length === 0 ? 0 : 1)
