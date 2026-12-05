/**
 * 连续过渡容器组件（零新增依赖）：
 *   - ModalShell：模式 b/f，从触发控件坐标 FLIP 展开为居中弹窗（不缩放宿主窗口），
 *     正文过半淡入防挤压模糊，关闭沿原路收回并归还键盘焦点；
 *   - AnimatedMenu：模式 f，下拉菜单从按钮角点展开，菜单项 25ms 错峰淡入，
 *     单枚悬停高亮胶囊随指针滑移，支持中途打断与关闭焦点回归。
 */
import React from 'react'
import {
  MOTION_EASE,
  RM_DURATION,
  prefersReducedMotion,
  safeAnimate,
  measureOriginDelta,
  snapshotRect,
  takeRecentTrigger,
  restoreFocus
} from '../lib/motion.js'

function ModalShell({ cardClassName, onClose, closeDisabled, enableEsc, children }) {
  const originRef = React.useRef(null)
  if (originRef.current === null) originRef.current = takeRecentTrigger()
  const backdropRef = React.useRef(null)
  const cardRef = React.useRef(null)
  const closingRef = React.useRef(false)
  const restoredRef = React.useRef(false)
  const closeCbRef = React.useRef(onClose)
  closeCbRef.current = onClose
  const disabledRef = React.useRef(!!closeDisabled)
  disabledRef.current = !!closeDisabled

  const restoreOnce = React.useCallback(() => {
    if (restoredRef.current) return
    restoredRef.current = true
    if (originRef.current && originRef.current.el) restoreFocus(originRef.current.el)
  }, [])

  // 卸载兜底归还焦点（含父组件捕获 Esc 直接置 null 的路径）
  React.useEffect(() => () => restoreOnce(), [restoreOnce])

  // 入场：从触发按钮矩形 FLIP 展开；正文延迟到 42% 后淡入，避免缩放阶段文字发虚
  React.useLayoutEffect(() => {
    const backdrop = backdropRef.current
    const card = cardRef.current
    if (!backdrop || !card) return
    const rm = prefersReducedMotion()
    if (rm) {
      safeAnimate(backdrop, [{ opacity: 0 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
    } else {
      const origin = originRef.current
      const srcRect = origin && origin.rect ? origin.rect : null
      const dstRect = snapshotRect(card)
      const delta = measureOriginDelta(srcRect, dstRect, 0.2)
      safeAnimate(backdrop, [
        { backgroundColor: 'rgba(0,0,0,0)' },
        { backgroundColor: 'rgba(0,0,0,.45)' }
      ], { duration: 260, easing: MOTION_EASE })
      if (delta) {
        safeAnimate(card, [
          { opacity: 0.35, transform: 'translate3d(' + delta.dx.toFixed(1) + 'px, ' + delta.dy.toFixed(1) + 'px, 0) scale(' + delta.sx.toFixed(3) + ', ' + delta.sy.toFixed(3) + ')', borderRadius: '16px' },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1, 1)', borderRadius: '10px' }
        ], { duration: 280, easing: MOTION_EASE })
      } else {
        safeAnimate(card, [
          { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.94)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
        ], { duration: 240, easing: MOTION_EASE })
      }
      const bodyEl = card.querySelector('.gp-modal-body')
      if (bodyEl) {
        safeAnimate(bodyEl, [
          { opacity: 0, offset: 0 },
          { opacity: 0, offset: 0.42 },
          { opacity: 1, offset: 1 }
        ], { duration: 280, easing: MOTION_EASE })
      }
    }
    try {
      if (typeof card.focus === 'function') card.focus({ preventScroll: true })
    } catch (e) { /* ignore */ }
  }, [])

  const requestClose = React.useCallback(() => {
    if (disabledRef.current || closingRef.current) return
    closingRef.current = true
    const backdrop = backdropRef.current
    const card = cardRef.current
    const finish = () => {
      restoreOnce()
      if (closeCbRef.current) closeCbRef.current()
    }
    if (!backdrop || !card) { finish(); return }
    const rm = prefersReducedMotion()
    let anim = null
    if (rm) {
      anim = safeAnimate(backdrop, [{ opacity: 1 }, { opacity: 0 }], { duration: RM_DURATION, easing: 'ease', fill: 'forwards' })
    } else {
      const origin = originRef.current
      const liveRect = origin && origin.el && origin.el.isConnected ? snapshotRect(origin.el) : (origin && origin.rect)
      const dstRect = snapshotRect(card)
      const delta = measureOriginDelta(liveRect, dstRect, 0.2)
      const bodyEl = card.querySelector('.gp-modal-body')
      if (bodyEl) {
        safeAnimate(bodyEl, [
          { opacity: 1, offset: 0 },
          { opacity: 0, offset: 0.32 },
          { opacity: 0, offset: 1 }
        ], { duration: 210, easing: MOTION_EASE, fill: 'forwards' })
      }
      safeAnimate(backdrop, [
        { backgroundColor: 'rgba(0,0,0,.45)' },
        { backgroundColor: 'rgba(0,0,0,0)' }
      ], { duration: 210, easing: MOTION_EASE, fill: 'forwards' })
      if (delta) {
        anim = safeAnimate(card, [
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1, 1)' },
          { opacity: 0, transform: 'translate3d(' + delta.dx.toFixed(1) + 'px, ' + delta.dy.toFixed(1) + 'px, 0) scale(' + delta.sx.toFixed(3) + ', ' + delta.sy.toFixed(3) + ')' }
        ], { duration: 210, easing: MOTION_EASE, fill: 'forwards' })
      } else {
        anim = safeAnimate(card, [
          { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
          { opacity: 0, transform: 'translate3d(0, 6px, 0) scale(0.95)' }
        ], { duration: 190, easing: MOTION_EASE, fill: 'forwards' })
      }
    }
    if (anim) anim.onfinish = finish
    else finish()
  }, [restoreOnce])

  // 未由外层捕获 Esc 的独立弹窗（面板设置 / 规则编辑器 / 生成模型）支持 Esc 优雅收起
  React.useEffect(() => {
    if (!enableEsc || typeof window === 'undefined') return
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      requestClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [enableEsc, requestClose])

  return React.createElement('div', {
    ref: backdropRef,
    className: 'gp-modal-backdrop',
    onClick: (e) => { e.stopPropagation(); requestClose() }
  },
    React.createElement('div', {
      ref: cardRef,
      tabIndex: -1,
      role: 'dialog',
      'aria-modal': true,
      className: cardClassName || 'gp-modal',
      onClick: (e) => e.stopPropagation()
    }, typeof children === 'function' ? children(requestClose) : children))
}

function AnimatedMenu({ open, anchor, style, contentKey, children }) {
  const [mounted, setMounted] = React.useState(!!open)
  const menuRef = React.useRef(null)
  const pillRef = React.useRef(null)
  const animRef = React.useRef(null)
  const originElRef = React.useRef(null)
  const prevOpenRef = React.useRef(false)
  const prevHeightRef = React.useRef(0)

  if (open && !mounted) setMounted(true)

  // 开合过渡：从按钮角点展开（240ms），选项 25ms 错峰淡入；关闭沿角点收回并归还焦点
  React.useLayoutEffect(() => {
    const el = menuRef.current
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = !!open
    if (!el) return
    if (animRef.current) {
      try { animRef.current.cancel() } catch (e) { /* ignore */ }
      animRef.current = null
    }
    const isLeft = anchor === 'left'
    const rm = prefersReducedMotion()
    if (open) {
      const trig = takeRecentTrigger()
      if (!wasOpen) originElRef.current = trig.el
      prevHeightRef.current = el.offsetHeight || 0
      if (rm) {
        animRef.current = safeAnimate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
      } else {
        const sx = isLeft ? '-4px' : '4px'
        animRef.current = safeAnimate(el, [
          { opacity: 0, transform: 'scale(0.86) translate3d(' + sx + ', -6px, 0)' },
          { opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)' }
        ], { duration: 240, easing: MOTION_EASE })
        const items = el.querySelectorAll('.gp-menu-item')
        const cap = Math.min(items.length, 10)
        for (let i = 0; i < cap; i++) {
          safeAnimate(items[i], [
            { opacity: 0, transform: 'translate3d(0, -4px, 0)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' }
          ], { duration: 170, delay: 65 + i * 25, easing: MOTION_EASE, fill: 'backwards' })
        }
      }
      if (!wasOpen) {
        const first = el.querySelector('.gp-menu-input, .gp-menu-item:not(:disabled)')
        if (first && typeof first.focus === 'function') {
          try { first.focus({ preventScroll: true }) } catch (e) { /* ignore */ }
        }
      }
    } else if (wasOpen && mounted) {
      const finish = () => {
        setMounted(false)
        if (originElRef.current) restoreFocus(originElRef.current)
        originElRef.current = null
      }
      if (rm) {
        animRef.current = safeAnimate(el, [{ opacity: 1 }, { opacity: 0 }], { duration: RM_DURATION, easing: 'ease', fill: 'forwards' })
      } else {
        const sx = isLeft ? '-4px' : '4px'
        animRef.current = safeAnimate(el, [
          { opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)' },
          { opacity: 0, transform: 'scale(0.88) translate3d(' + sx + ', -6px, 0)' }
        ], { duration: 180, easing: MOTION_EASE, fill: 'forwards' })
      }
      if (animRef.current) animRef.current.onfinish = finish
      else finish()
    }
  }, [open, mounted, anchor])

  // 菜单内部高度变化平滑过渡（例如分支异步载入完成、点「新建分支」切出输入框）
  React.useLayoutEffect(() => {
    const el = menuRef.current
    if (!el || !open) return
    const nextH = el.offsetHeight || 0
    const prevH = prevHeightRef.current
    prevHeightRef.current = nextH
    if (!prevH || !nextH || Math.abs(nextH - prevH) < 2 || prefersReducedMotion()) return
    const sy = Math.max(0.25, Math.min(2.5, prevH / nextH))
    safeAnimate(el, [
      { transform: 'scaleY(' + sy.toFixed(3) + ')' },
      { transform: 'scaleY(1)' }
    ], { duration: 220, easing: MOTION_EASE })
  }, [contentKey, open])

  if (!mounted) return null

  const movePill = (e) => {
    const pill = pillRef.current
    if (!pill || !e || !e.target || typeof e.target.closest !== 'function') return
    const item = e.target.closest('.gp-menu-item')
    if (!item || item.disabled) { pill.style.opacity = '0'; return }
    pill.style.opacity = '1'
    pill.style.height = item.offsetHeight + 'px'
    pill.style.transform = 'translate3d(0, ' + item.offsetTop + 'px, 0)'
  }
  const hidePill = () => { if (pillRef.current) pillRef.current.style.opacity = '0' }

  const originStyle = {
    transformOrigin: anchor === 'left' ? 'top left' : 'top right',
    pointerEvents: open ? 'auto' : 'none'
  }
  const mergedStyle = style ? Object.assign({}, originStyle, style) : originStyle

  return React.createElement('div', {
    ref: menuRef,
    className: 'gp-menu gp-menu-anim',
    style: mergedStyle,
    onClick: (e) => e.stopPropagation(),
    onPointerOver: movePill,
    onPointerLeave: hidePill
  },
    React.createElement('div', { ref: pillRef, className: 'gp-menu-hover-pill', 'aria-hidden': true }),
    children)
}

export { ModalShell, AnimatedMenu }
