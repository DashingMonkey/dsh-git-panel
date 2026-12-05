/** 通知栈渲染（overlay 注册项；pushToast/removeToast 在 store.js）。
 *  插入与顶部移除时对栈内兄弟条目执行 FLIP translateY 补位，避免剩余通知瞬间跳动。 */
import React from 'react'
import { useStore } from '../store.js'
import { MOTION_EASE, prefersReducedMotion, safeAnimate } from '../lib/motion.js'

function ToastLayer() {
  const s = useStore()
  const stackRef = React.useRef(null)
  const prevTopsRef = React.useRef(new Map())
  const toasts = s.toasts || []

  React.useLayoutEffect(() => {
    const stack = stackRef.current
    if (!stack || typeof stack.querySelectorAll !== 'function') return
    const nodes = stack.querySelectorAll('[data-toast-id]')
    const nextTops = new Map()
    const rm = prefersReducedMotion()
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i]
      const id = el.getAttribute('data-toast-id')
      if (!id) continue
      const rect = el.getBoundingClientRect()
      nextTops.set(id, rect.top)
      if (rm) continue
      const prevTop = prevTopsRef.current.get(id)
      if (prevTop == null) continue
      const dy = prevTop - rect.top
      if (Math.abs(dy) >= 0.5) {
        safeAnimate(el, [
          { transform: 'translate3d(0, ' + dy.toFixed(1) + 'px, 0)' },
          { transform: 'translate3d(0, 0, 0)' }
        ], { duration: 240, easing: MOTION_EASE })
      }
    }
    prevTopsRef.current = nextTops
  }, [toasts])

  return React.createElement('div', { className: 'gp-toast-stack', ref: stackRef },
    toasts.map((t) => React.createElement('div', {
      key: t.id,
      'data-toast-id': t.id,
      className: 'gp-toast gp-toast-' + t.kind + (t.exiting ? ' gp-toast-exit' : '')
    }, t.text)))
}
export { ToastLayer }
