/**
 * 行为回归：界面连续性动画基础原语（src/client/lib/motion.js）真值表 + 全套 10 项接线与产物防漂移。
 *
 * 覆盖：
 *   A) easeFastOut 曲线性质：端点精确 0/1、严格单调递增、快起慢停（t=0.32 时进度 > 0.65）；
 *   B) measureOriginDelta / pillInsetFor 几何计算与越界保护；
 *   C) prefersReducedMotion 在无 matchMedia、false、true 三态下的安全行为；
 *   D) safeAnimate / restoreFocus 在空节点或无 animate 环境静默降级不抛错；
 *   E) 10 项连续过渡（#1–#10）的源码接线与构建产物 lib/client.js 防漂移。
 *
 * npm test 一部分；非 0 退出 = 失败。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MOTION_EASE,
  RM_DURATION,
  prefersReducedMotion,
  easeFastOut,
  safeAnimate,
  measureOriginDelta,
  restoreFocus,
  pillInsetFor
} from '../src/client/lib/motion.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const R = (p) => readFileSync(join(ROOT, p), 'utf8')
const results = []
const scenario = (name, checks) => {
  const failed = checks.filter((c) => !c.ok)
  results.push({ name, failed })
  console.log((failed.length ? '✗ ' : '✓ ') + name + (failed.length ? '\n    ' + failed.map((f) => f.msg).join('\n    ') : ''))
}
const eq = (a, b, msg) => ({ ok: a === b, msg: msg + `（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）` })
const has = (hay, needle, msg) => ({ ok: String(hay).includes(String(needle)), msg })

// ---- A) easeFastOut 曲线性质 ----
{
  const samples = [0, 0.1, 0.2, 0.32, 0.5, 0.75, 1].map((t) => easeFastOut(t))
  let mono = true
  for (let i = 1; i < samples.length; i++) if (samples[i] < samples[i - 1]) mono = false
  scenario('A easeFastOut 快起慢停曲线', [
    eq(MOTION_EASE, 'cubic-bezier(.32, .72, 0, 1)', '统一曲线 token'),
    eq(RM_DURATION, 150, 'Reduce Motion 淡变时长 150ms'),
    eq(easeFastOut(0), 0, '起点严格为 0'),
    eq(easeFastOut(1), 1, '终点严格为 1'),
    eq(mono, true, '采样点严格单调递增'),
    { ok: easeFastOut(0.32) > 0.75 && easeFastOut(0.32) < 0.95, msg: '快起慢停特性（t=0.32 进 0.75~0.95，实际 ' + easeFastOut(0.32).toFixed(3) + '）' }
  ])
}

// ---- B) 几何计算与保护 ----
{
  const d = measureOriginDelta(
    { left: 100, top: 20, width: 40, height: 20 },
    { left: 200, top: 100, width: 400, height: 200 },
    0.16
  )
  const clip = pillInsetFor(
    { clientWidth: 160, clientHeight: 28 },
    { offsetLeft: 60, offsetWidth: 50, offsetTop: 2, offsetHeight: 24 },
    0,
    5
  )
  scenario('B FLIP 原点差值与胶囊 clip-path', [
    eq(d.dx, -280, '中心 dx = 120 - 400 = -280'),
    eq(d.dy, -170, '中心 dy = 30 - 200 = -170'),
    eq(d.sx, 0.16, '过小缩放比按 minScale 钳制'),
    eq(measureOriginDelta(null, { width: 100, height: 100 }), null, '缺起点矩形返回 null'),
    eq(clip, 'inset(2.0px 50.0px 2.0px 60.0px round 5px)', 'clip-path 像素计算准确')
  ])
}

// ---- C) prefersReducedMotion 安全降级 ----
{
  const prevWin = globalThis.window
  try {
    delete globalThis.window
    const noWin = prefersReducedMotion()
    globalThis.window = { matchMedia: () => ({ matches: false }) }
    const rmOff = prefersReducedMotion()
    globalThis.window = { matchMedia: () => ({ matches: true }) }
    const rmOn = prefersReducedMotion()
    scenario('C prefersReducedMotion 三态检测', [
      eq(noWin, false, '无 window 环境返回 false 不抛错'),
      eq(rmOff, false, '系统未开启减弱动态 → false'),
      eq(rmOn, true, '系统开启减弱动态 → true')
    ])
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
}

// ---- D) safeAnimate / restoreFocus 兜底 ----
{
  let threw = false
  let focused = false
  try {
    safeAnimate(null, [], {})
    safeAnimate({}, [], {})
    safeAnimate({ animate: () => { throw new Error('boom') } }, [], {})
    restoreFocus(null)
    restoreFocus({ isConnected: false, focus: () => { focused = true } })
    const disconnectedOk = !focused
    restoreFocus({ isConnected: true, focus: () => { focused = true } })
    scenario('D safeAnimate / restoreFocus 安全降级', [
      eq(threw, false, '异常与空入参均不抛出'),
      eq(disconnectedOk, true, '已脱离文档的元素不聚焦'),
      eq(focused, true, '在文档中的触发元素正常归还焦点')
    ])
  } catch (e) {
    threw = true
    scenario('D safeAnimate / restoreFocus 安全降级', [eq(threw, false, '不应抛错: ' + e.message)])
  }
}

// ---- E) 10 项接线与产物防漂移 ----
{
  const STYLES = R('src/client/styles.js')
  const INDEX = R('src/client/index.js')
  const REPO = R('src/client/components/RepoCard/index.js')
  const COMMIT = R('src/client/components/RepoCard/CommitArea.js')
  const GRAPH = R('src/client/components/GitGraphView.js')
  const DIFF = R('src/client/components/DiffDrawer.js')
  const PANEL = R('src/client/components/GitPanelMain.js')
  const COLL = R('src/client/hooks/useCollapseAnimation.js')
  const TOAST = R('src/client/components/ToastLayer.js')
  const MODALS = R('src/client/components/modals.js')
  const RULE = R('src/client/components/RuleEditorModal.js')
  const GEN = R('src/client/components/GenModelModal.js')
  const PUSH = R('src/client/components/RepoCard/PushFailModal.js')
  const BUNDLE = R('lib/client.js')

  scenario('E 10 项连续过渡接线与产物防漂移', [
    has(STYLES, '--gp-ease: cubic-bezier(.32, .72, 0, 1)', '#10 统一动效曲线 token'),
    has(STYLES, '@media (prefers-reduced-motion: reduce)', '#10 全局 Reduce Motion 规则'),
    has(INDEX, 'installTriggerTracker()', '#10 触发控件坐标追踪挂载'),
    has(REPO, 'gp-flip-flying', '#1 文件跨组 FLIP 飞行升层'),
    has(REPO, 'gp-chev-rot', '#1/#7 单枚旋转箭头'),
    has(REPO, 'AnimatedMenu', '#2 分支/更多菜单角点展开'),
    has(COMMIT, 'AnimatedMenu', '#2 规则菜单角点展开'),
    has(GRAPH, 'gp-tab-pill', '#3 历史图谱页签拉伸胶囊'),
    has(GEN, 'gp-effort-pill', '#3 思考强度分段拉伸胶囊'),
    has(COLL, 'toggleCollapse', '#4 面板折叠中途可打断反转'),
    has(PANEL, 'gp-panel-morphing', '#4 主面板↔竖条单容器变形'),
    has(DIFF, 'measureOriginDelta', '#5 Diff 图片预览 → Lightbox 共享元素展开'),
    has(MODALS, 'ModalShell', '#6 ConfirmModal/LayoutSettingsModal 走 ModalShell'),
    has(RULE, 'ModalShell', '#6 RuleEditorModal 走 ModalShell'),
    has(GEN, 'ModalShell', '#6 GenModelModal 走 ModalShell'),
    has(PUSH, 'ModalShell', '#6 PushFailModal 走 ModalShell'),
    has(GRAPH, 'clipBottom > 0.2', '#7 历史提交行内展开 translateY + clipPath 同帧锁步'),
    has(STYLES, '.gp-grow { background: var(--dsw-alias-bg-layer-1)', '#7 历史提交行实底不透'),
    has(GRAPH, 'MOTION_EASE_INOUT', '#8 悬停提交详情单元素滑移'),
    has(TOAST, 'data-toast-id', '#9 Toast 栈兄弟条目 FLIP 补位'),
    has(BUNDLE, 'prefers-reduced-motion', 'bundle 含 Reduce Motion 规则'),
    has(BUNDLE, 'gp-flip-flying', 'bundle 含文件 FLIP 样式'),
    has(BUNDLE, 'gp-panel-morphing', 'bundle 含面板变形样式')
  ])
}

const failed = results.filter((r) => r.failed.length > 0)
console.log('\n' + (failed.length === 0
  ? `✓ 连续过渡动画回归：${results.length} 组全部通过`
  : `✗ 连续过渡动画回归：${failed.length}/${results.length} 组失败\n` + failed.map((f) => '  - ' + f.name + '\n    ' + f.failed.map((x) => x.msg).join('\n    ')).join('\n')))
process.exit(failed.length === 0 ? 0 : 1)
