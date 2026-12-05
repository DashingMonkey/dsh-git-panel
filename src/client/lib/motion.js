/**
 * 界面连续性动画基础原语（零外部依赖，Web / Electron 桌面版同构）：
 *   - 统一快起慢停曲线 cubic-bezier(.32, .72, 0, 1) 与桌面端 2/3 时长；
 *   - prefers-reduced-motion 自动降级为 ~150ms 透明度切换，零位移/缩放；
 *   - FLIP 坐标测绘与安全 WAAPI 封装（老环境/vm 冒烟静默退化，绝不抛错）；
 *   - 触发控件原点捕获（弹窗/菜单从触发按钮坐标展开，关闭归还焦点）。
 */

const MOTION_EASE = 'cubic-bezier(.32, .72, 0, 1)'
const MOTION_EASE_INOUT = 'cubic-bezier(.4, 0, .2, 1)'
const RM_DURATION = 150

// 检测系统「减弱动态」设置（Node/vm 或老环境无 matchMedia 时返回 false）
function prefersReducedMotion() {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return !!window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch (e) { return false }
}

function nowMs() {
  try {
    if (typeof window !== 'undefined' && window.performance && typeof window.performance.now === 'function') {
      return window.performance.now()
    }
  } catch (e) { /* ignore */ }
  return Date.now()
}

// 精确求解 cubic-bezier(.32, .72, 0, 1) 的纵坐标：供 rAF 帧锁步动画（面板变形 / 手风琴）复用
function easeFastOut(t) {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const p1x = 0.32, p1y = 0.72, p2x = 0, p2y = 1
  let u = t
  for (let i = 0; i < 6; i++) {
    const inv = 1 - u
    const x = 3 * inv * inv * u * p1x + 3 * inv * u * u * p2x + u * u * u
    const dx = 3 * inv * inv * p1x + 6 * inv * u * (p2x - p1x) + 3 * u * u * (1 - p2x)
    if (Math.abs(dx) < 1e-6) break
    u = Math.min(1, Math.max(0, u - (x - t) / dx))
  }
  const inv = 1 - u
  return 3 * inv * inv * u * p1y + 3 * inv * u * u * p2y + u * u * u
}

// 安全调用 Web Animations API（不支持或已卸载时返回 null，不抛错）
function safeAnimate(el, keyframes, opts) {
  try {
    if (!el || typeof el.animate !== 'function') return null
    return el.animate(keyframes, opts)
  } catch (e) { return null }
}

// 计算从起点矩形到终点矩形的中心位移与缩放比（FLIP transform 逆变换）
function measureOriginDelta(srcRect, dstRect, minScale) {
  const ms = minScale || 0.16
  if (!srcRect || !dstRect || !dstRect.width || !dstRect.height) return null
  const dx = (srcRect.left + srcRect.width / 2) - (dstRect.left + dstRect.width / 2)
  const dy = (srcRect.top + srcRect.height / 2) - (dstRect.top + dstRect.height / 2)
  const sx = Math.max(ms, Math.min(2, srcRect.width / dstRect.width))
  const sy = Math.max(ms, Math.min(2, srcRect.height / dstRect.height))
  return { dx, dy, sx, sy }
}

// ===== 最近一次交互控件捕获（供各弹窗自动识别触发原点与焦点回归目标） =====
let lastTrigger = null // { el, rect, ts }

function snapshotRect(el) {
  try {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null
    const r = el.getBoundingClientRect()
    if (!r || (r.width === 0 && r.height === 0)) return null
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom }
  } catch (e) { return null }
}

function recordTriggerEl(el) {
  if (!el) return
  const rect = snapshotRect(el)
  if (!rect) return
  lastTrigger = { el, rect, ts: Date.now() }
}

// 读取近期（< 900ms）记录的触发控件；超时或不在文档中时回退 activeElement
function takeRecentTrigger() {
  const now = Date.now()
  if (lastTrigger && now - lastTrigger.ts < 900) {
    const liveRect = lastTrigger.el && lastTrigger.el.isConnected ? snapshotRect(lastTrigger.el) : null
    return { el: lastTrigger.el, rect: liveRect || lastTrigger.rect }
  }
  try {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (active && active !== document.body && active !== document.documentElement) {
      return { el: active, rect: snapshotRect(active) }
    }
  } catch (e) { /* ignore */ }
  return { el: null, rect: null }
}

// 在 apply() 挂载一次捕获监听（卸载时清理），自动记录面板/菜单内按钮的点击坐标
function installTriggerTracker() {
  if (typeof document === 'undefined') return () => {}
  const pickTrigger = (target) => {
    if (!target || typeof target.closest !== 'function') return null
    const btn = target.closest('button, [role="button"], .gp-img-box')
    if (!btn) return null
    if (!btn.closest('.gp-panel, .gp-menu, .gp-diff-drawer, .gp-modal, .gp-rail')) return null
    return btn
  }
  const onPointer = (e) => {
    const btn = pickTrigger(e && e.target)
    if (btn) recordTriggerEl(btn)
  }
  const onKey = (e) => {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return
    const btn = pickTrigger(e.target)
    if (btn) recordTriggerEl(btn)
  }
  document.addEventListener('pointerdown', onPointer, true)
  document.addEventListener('keydown', onKey, true)
  return () => {
    document.removeEventListener('pointerdown', onPointer, true)
    document.removeEventListener('keydown', onKey, true)
    lastTrigger = null
  }
}

// 焦点安全归还（仅当元素仍在文档中时聚焦，避免滚动跳动）
function restoreFocus(el) {
  try {
    if (el && el.isConnected && typeof el.focus === 'function') {
      el.focus({ preventScroll: true })
    }
  } catch (e) { /* ignore */ }
}

// ===== 模式 g：标签栏选中胶囊（前缘先动、后缘跟上、最长处高度压缩 ~15%） =====
function pillInsetFor(track, btn, padY, radius) {
  const W = track.clientWidth || 1
  const H = track.clientHeight || 1
  const l = btn.offsetLeft
  const r = Math.max(0, W - (btn.offsetLeft + btn.offsetWidth))
  const t = btn.offsetTop + (padY || 0)
  const b = Math.max(0, H - (btn.offsetTop + btn.offsetHeight) + (padY || 0))
  return 'inset(' + t.toFixed(1) + 'px ' + r.toFixed(1) + 'px ' + b.toFixed(1) + 'px ' + l.toFixed(1) + 'px round ' + (radius || 5) + 'px)'
}

function animateStretchyPill(track, pill, fromBtn, toBtn, opts) {
  if (!track || !pill || !toBtn) return
  const radius = (opts && opts.radius) || 5
  const duration = (opts && opts.duration) || 275
  const endClip = pillInsetFor(track, toBtn, 0, radius)
  if (!fromBtn || fromBtn === toBtn) {
    pill.style.clipPath = endClip
    return
  }
  if (prefersReducedMotion()) {
    pill.style.clipPath = endClip
    safeAnimate(pill, [{ opacity: 0.45 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
    return
  }
  const W = track.clientWidth || 1
  const H = track.clientHeight || 1
  const movingRight = toBtn.offsetLeft > fromBtn.offsetLeft
  const fL = fromBtn.offsetLeft
  const fR = Math.max(0, W - (fromBtn.offsetLeft + fromBtn.offsetWidth))
  const tL = toBtn.offsetLeft
  const tR = Math.max(0, W - (toBtn.offsetLeft + toBtn.offsetWidth))
  const midL = movingRight ? (fL + (tL - fL) * 0.18) : (fL + (tL - fL) * 0.88)
  const midR = movingRight ? (fR + (tR - fR) * 0.88) : (fR + (tR - fR) * 0.18)
  const squashPx = Math.max(1.4, toBtn.offsetHeight * 0.075)
  const t0 = toBtn.offsetTop
  const b0 = Math.max(0, H - (toBtn.offsetTop + toBtn.offsetHeight))
  const startClip = 'inset(' + t0.toFixed(1) + 'px ' + fR.toFixed(1) + 'px ' + b0.toFixed(1) + 'px ' + fL.toFixed(1) + 'px round ' + radius + 'px)'
  const stretchClip = 'inset(' + (t0 + squashPx).toFixed(1) + 'px ' + midR.toFixed(1) + 'px ' + (b0 + squashPx).toFixed(1) + 'px ' + midL.toFixed(1) + 'px round ' + radius + 'px)'
  pill.style.clipPath = endClip
  safeAnimate(pill, [
    { clipPath: startClip, offset: 0 },
    { clipPath: stretchClip, offset: 0.42 },
    { clipPath: endClip, offset: 1 }
  ], { duration, easing: MOTION_EASE })
}

export {
  MOTION_EASE,
  MOTION_EASE_INOUT,
  RM_DURATION,
  prefersReducedMotion,
  nowMs,
  easeFastOut,
  safeAnimate,
  measureOriginDelta,
  snapshotRect,
  recordTriggerEl,
  takeRecentTrigger,
  installTriggerTracker,
  restoreFocus,
  pillInsetFor,
  animateStretchyPill
}
