/**
 * 面板 ↔ 折叠竖条连续变形动效（模式 c + 规则 3.5 中途可打断）：
 *   - 连续进度 progress ∈ [0, 1]（0 = 展开，1 = 折叠），由 rAF + cubic-bezier(.32,.72,0,1) 驱动；
 *   - 绝不锁定输入：过渡中途再次触发时立刻取消当前帧并从当前 progress 平滑折返；
 *   - Reduce Motion 时不位移裁剪，走 150ms 透明度渐变；动效落定才写回 collapsed 与 localStorage。
 */
import React from 'react'
import { store, savePrefBool } from '../store.js'
import { RM_DURATION, prefersReducedMotion, nowMs, easeFastOut } from '../lib/motion.js'

const MORPH_DURATION = 280

function useCollapseAnimation(onBeforeCollapse) {
  // null | { dir: 'collapse' | 'expand', entered: true, progress: 0..1 }
  const [collAnim, setCollAnim] = React.useState(null)
  const rafRef = React.useRef(0)
  const progressRef = React.useRef(store.get().collapsed ? 1 : 0)
  const dirRef = React.useRef(null)
  const beforeRef = React.useRef(onBeforeCollapse)
  beforeRef.current = onBeforeCollapse

  const cancelRaf = React.useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }, [])

  React.useEffect(() => () => cancelRaf(), [cancelRaf])

  const startDir = React.useCallback((dir) => {
    const toCollapsed = dir === 'collapse'
    const targetP = toCollapsed ? 1 : 0
    // 已在目标态且未在动画中，忽略冗余调用
    if (!rafRef.current && store.get().collapsed === toCollapsed) return
    if (toCollapsed && beforeRef.current) beforeRef.current()

    // 若当前静止，从真实 store 态起步；若中途打断，直接从当前帧 progressRef 接管
    const startP = rafRef.current ? progressRef.current : (store.get().collapsed ? 1 : 0)
    cancelRaf()
    dirRef.current = dir

    const rm = prefersReducedMotion()
    const span = Math.abs(targetP - startP)
    const duration = rm ? RM_DURATION : Math.max(120, Math.round(MORPH_DURATION * Math.max(0.35, span)))
    const t0 = nowMs()

    // 若环境无 requestAnimationFrame（vm 冒烟等），直接切态
    if (typeof requestAnimationFrame !== 'function') {
      progressRef.current = targetP
      dirRef.current = null
      savePrefBool('gp-collapsed', toCollapsed)
      store.set((st) => ({ ...st, collapsed: toCollapsed }))
      setCollAnim(null)
      return
    }

    setCollAnim({ dir, entered: true, progress: startP })
    const tick = () => {
      const elapsed = nowMs() - t0
      const raw = Math.min(1, Math.max(0, elapsed / duration))
      const eased = rm ? raw : easeFastOut(raw)
      const p = startP + (targetP - startP) * eased
      progressRef.current = p
      if (raw < 1) {
        setCollAnim({ dir, entered: true, progress: p })
        rafRef.current = requestAnimationFrame(tick)
      } else {
        rafRef.current = 0
        progressRef.current = targetP
        dirRef.current = null
        savePrefBool('gp-collapsed', toCollapsed)
        store.set((st) => ({ ...st, collapsed: toCollapsed }))
        setCollAnim(null)
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [cancelRaf])

  const startCollapse = React.useCallback(() => startDir('collapse'), [startDir])
  const startExpand = React.useCallback(() => startDir('expand'), [startDir])
  const toggleCollapse = React.useCallback(() => {
    const curDir = dirRef.current
    if (curDir) startDir(curDir === 'collapse' ? 'expand' : 'collapse')
    else startDir(store.get().collapsed ? 'expand' : 'collapse')
  }, [startDir])

  return { collAnim, startCollapse, startExpand, toggleCollapse }
}
export { useCollapseAnimation }
