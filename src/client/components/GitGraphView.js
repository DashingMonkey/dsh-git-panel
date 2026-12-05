/** 历史区：SVG 图谱（lane 配色/圆角合并线）+ 行内展开文件列表（零重叠同帧锁步）+ 悬停详情单浮层滑移。 */
import React from 'react'
import { callRpc } from '../api.js'
import { tr, fmt } from '../i18n.js'
import { getTimer } from '../runtime.js'
import { pushToast, savePrefBool, store, useStore } from '../store.js'
import { icon } from '../icons.js'
import { computeGraph, laneColor, parseRefs } from '../lib/graph.js'
import { glyphOf, splitPath } from '../lib/util.js'
import {
  MOTION_EASE,
  MOTION_EASE_INOUT,
  RM_DURATION,
  prefersReducedMotion,
  nowMs,
  easeFastOut,
  safeAnimate,
  pillInsetFor,
  animateStretchyPill
} from '../lib/motion.js'
import { useVariableRows } from '../hooks/useVariableRows.js'

// 统计行：取 git --stat 汇总行原文（保留 git 的单复数措辞），insertions 段绿色、deletions 段红色
// 找不到汇总行（合并提交无统计 / git 输出本地化）时返回 null，该段不显示
function renderStatSummary(stat) {
  const line = String(stat || '').split('\n').map((l) => l.trim()).find((l) => /\d+\s+files?\s+changed/.test(l))
  if (!line) return null
  const parts = line.split(/(\d+\s+insertions?\(\+\)|\d+\s+deletions?\(-\))/g).filter((s) => s)
  return parts.map((seg, i) => {
    if (/insertions?\(\+\)/.test(seg)) return React.createElement('span', { key: i, className: 'gp-cd-add' }, seg)
    if (/deletions?\(-\)/.test(seg)) return React.createElement('span', { key: i, className: 'gp-cd-del' }, seg)
    return seg
  })
}

// 展开区内容：loading / 错误 / 空（合并提交）提示，或文件列表（点击复用 DiffDrawer）
function CommitFilesPanel({ e, repo, filesCache, diffSel, onOpenDiff, style }) {
  const d = filesCache.current.get(e.hash)
  if (!d || d.loading) return React.createElement('div', { className: 'gp-grow-files gp-grow-files-note', style }, React.createElement('span', { className: 'gp-spinner' }), tr('loadingFiles'))
  if (d.error) return React.createElement('div', { className: 'gp-grow-files gp-grow-files-note gp-danger', style }, d.error)
  if (d.files.length === 0) return React.createElement('div', { className: 'gp-grow-files gp-grow-files-note', style }, tr('commitNoFiles'))
  return React.createElement('div', { className: 'gp-grow-files', style },
    d.files.map((f) => {
      const gl = glyphOf(f.status, ' ')
      const { seg, dir } = splitPath(f.path)
      return React.createElement('div', {
        key: f.path, className: 'gp-gfile' + (diffSel && !diffSel.closing && diffSel.repoId === repo.id && diffSel.group === 'commit' && diffSel.hash === e.hash && diffSel.path === f.path ? ' gp-gfile-active' : ''),
        title: f.path + (f.oldPath ? '  ←  ' + f.oldPath : ''),
        onClick: (ev) => { ev.stopPropagation(); onOpenDiff(repo, { path: f.path, x: f.status, y: ' ', hash: e.hash, short: e.short, orig: f.oldPath || undefined }, 'commit') }
      },
        React.createElement('span', { className: 'gp-diff-glyph ' + gl.cls }, gl.g),
        React.createElement('span', { className: 'gp-gfile-name' }, seg),
        dir ? React.createElement('span', { className: 'gp-gfile-dir' }, dir) : null,
        f.oldPath ? React.createElement('span', { className: 'gp-gfile-orig', title: f.oldPath }, '← ' + (f.oldPath.replace(/\/+$/, '').split('/').pop() || f.oldPath)) : null,
        React.createElement('span', { className: 'gp-spacer' }),
        React.createElement('span', { className: 'gp-gfile-stats' },
          f.adds != null && f.adds > 0 ? React.createElement('span', { className: 'gp-gf-add' }, '+' + f.adds) : null,
          f.dels != null && f.dels > 0 ? React.createElement('span', { className: 'gp-gf-del' }, '−' + f.dels) : null))
    }))
}

// 悬停提交详情浮层（#8 模式 f 单元素跟随）：定位在行左侧（上下不越视口），
// 首次悬停从行左缘展开（220ms），行间移动复用同一 DOM 经 translate3d 滑移（180ms ease-in-out），
// 移出平滑收起；数据来自 detailCache（ensureDetail 懒加载，载入完成由 bumpHover 触发重渲染）。
function CommitDetailPop({ hover, detailCache, onMouseEnter, onMouseLeave }) {
  const [mounted, setMounted] = React.useState(!!hover)
  const popRef = React.useRef(null)
  const animRef = React.useRef(null)
  const lastHoverRef = React.useRef(hover)
  const wasOpenRef = React.useRef(false)
  const prevPosRef = React.useRef(null)
  if (hover) lastHoverRef.current = hover
  if (hover && !mounted) setMounted(true)

  const active = hover || lastHoverRef.current
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800
  const POPW = 480
  const POPH = Math.round(vh * 0.5)
  const left = active ? Math.round(Math.max(8, active.left - POPW - 10)) : 8
  const top = active ? Math.round(Math.max(8, Math.min(active.top - 8, vh - POPH - 12))) : 8

  React.useLayoutEffect(() => {
    const el = popRef.current
    const wasOpen = wasOpenRef.current
    const isOpen = !!hover
    wasOpenRef.current = isOpen
    if (!el) return
    if (animRef.current) {
      try { animRef.current.cancel() } catch (e) { /* ignore */ }
      animRef.current = null
    }
    const rm = prefersReducedMotion()
    const restTr = 'translate3d(' + left + 'px, ' + top + 'px, 0)'
    if (isOpen && !wasOpen) {
      prevPosRef.current = { left, top }
      if (rm) {
        animRef.current = safeAnimate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
      } else {
        animRef.current = safeAnimate(el, [
          { opacity: 0, transform: 'translate3d(' + (left + 14) + 'px, ' + top + 'px, 0) scale(0.95)' },
          { opacity: 1, transform: restTr + ' scale(1)' }
        ], { duration: 220, easing: MOTION_EASE })
      }
    } else if (isOpen && wasOpen) {
      const prev = prevPosRef.current
      prevPosRef.current = { left, top }
      if (prev && (Math.abs(prev.left - left) >= 0.5 || Math.abs(prev.top - top) >= 0.5)) {
        if (rm) {
          animRef.current = safeAnimate(el, [{ opacity: 0.45 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
        } else {
          animRef.current = safeAnimate(el, [
            { transform: 'translate3d(' + prev.left + 'px, ' + prev.top + 'px, 0)' },
            { transform: restTr }
          ], { duration: 180, easing: MOTION_EASE_INOUT })
        }
      }
    } else if (!isOpen && wasOpen && mounted) {
      prevPosRef.current = null
      const finish = () => { setMounted(false) }
      if (rm) {
        animRef.current = safeAnimate(el, [{ opacity: 1 }, { opacity: 0 }], { duration: RM_DURATION, easing: 'ease', fill: 'forwards' })
      } else {
        animRef.current = safeAnimate(el, [
          { opacity: 1, transform: restTr + ' scale(1)' },
          { opacity: 0, transform: 'translate3d(' + (left + 10) + 'px, ' + top + 'px, 0) scale(0.96)' }
        ], { duration: 165, easing: MOTION_EASE, fill: 'forwards' })
      }
      if (animRef.current) animRef.current.onfinish = finish
      else finish()
    }
  }, [hover, left, top, mounted])

  if (!mounted || !active) return null
  const d = detailCache.current.get(active.hash)
  const short = active.short || String(active.hash || '').slice(0, 7)
  let inner
  if (!d || d.loading) inner = React.createElement('div', { className: 'gp-empty' }, tr('loadingDetail'))
  else if (d.error) inner = React.createElement('div', { className: 'gp-empty' }, d.error)
  else {
    // message 全文原样展示：统一字号字重、保留空行与换行（不再单独加粗首行）；
    // markdown-lite：'- ' / '* ' 开头的行渲染为圆点列表项
    const msgLines = String(d.data.message || '').replace(/\r\n/g, '\n').split('\n')
    while (msgLines.length > 1 && msgLines[msgLines.length - 1].trim() === '') msgLines.pop()
    const msgEls = msgLines.map((ln, li) => {
      const bm = ln.match(/^(\s*)[-*]\s+(.*)$/)
      if (bm) return React.createElement('div', { key: li, className: 'gp-cd-li', style: { paddingLeft: Math.min(24, bm[1].replace(/\t/g, '    ').length * 6) } },
        React.createElement('span', { className: 'gp-cd-bullet' }, '•'),
        React.createElement('span', { className: 'gp-cd-li-text' }, bm[2]))
      if (ln.trim() === '') return React.createElement('div', { key: li, className: 'gp-cd-blank' })
      return React.createElement('div', { key: li, className: 'gp-cd-line' }, ln)
    })
    // refs pill：本地分支（含当前）=品牌色，远程=绿，tag=琥珀；仅该提交带 refs 时显示
    const refs = parseRefs(active.refs)
    const refChips = []
    if (refs.current) refChips.push(React.createElement('span', { key: 'c', className: 'gp-cd-ref gp-cd-ref-cur' }, refs.current))
    refs.branches.forEach((b, bi) => refChips.push(React.createElement('span', { key: 'b' + bi, className: 'gp-cd-ref gp-cd-ref-local' }, b)))
    refs.remotes.forEach((r, ri) => refChips.push(React.createElement('span', { key: 'r' + ri, className: 'gp-cd-ref gp-cd-ref-remote' }, r)))
    refs.tags.forEach((t, ti) => refChips.push(React.createElement('span', { key: 't' + ti, className: 'gp-cd-ref gp-cd-ref-tag' }, t)))
    const statSum = renderStatSummary(d.data.stat)
    // 点击整行复制**完整**哈希：优先 Async Clipboard API（安全上下文），不可用或抛错时
    // 回退 execCommand + 隐藏 textarea（旧浏览器 / 非安全上下文）。成功 toast 回声——
    // 没有它用户无法确认「点过了」。async 内捕获全部异常，绝不冒泡成渲染错误。
    const copyFullHash = async () => {
      const text = String(active.hash || '')
      if (!text) return
      let ok = false
      // clipboard 非 no-undef 白名单全局（lint 约定见 lint-client.mjs），经 window 取用
      const clip = window.navigator && window.navigator.clipboard
      try { if (clip && clip.writeText) { await clip.writeText(text); ok = true } } catch (e) { /* 走回退 */ }
      if (!ok) {
        try {
          const ta = document.createElement('textarea')
          ta.value = text
          ta.setAttribute('readonly', '')
          ta.style.position = 'fixed'
          ta.style.left = '-9999px'
          ta.style.top = '-9999px'
          document.body.appendChild(ta)
          ta.select()
          ok = document.execCommand('copy')
          document.body.removeChild(ta)
        } catch (e) { ok = false }
      }
      pushToast(ok ? 'success' : 'error', ok ? fmt(tr('copiedHash'), { s: short }) : tr('copyFailed'))
    }
    inner = React.createElement('div', null,
      React.createElement('div', { className: 'gp-cd-sec gp-cd-head' },
        React.createElement('span', { className: 'gp-cd-person' }, icon('person', 14)),
        React.createElement('span', { className: 'gp-cd-author' }, d.data.author),
        React.createElement('span', { className: 'gp-cd-date' }, (d.data.date || '').replace('T', ' ').slice(0, 16))),
      React.createElement('div', { className: 'gp-cd-sec gp-cd-msg' }, msgEls),
      statSum ? React.createElement('div', { className: 'gp-cd-sec gp-cd-sum' }, statSum) : null,
      refChips.length > 0 ? React.createElement('div', { className: 'gp-cd-sec gp-cd-refs' }, refChips) : null,
      // 哈希行 = 复制入口：点击整行复制完整哈希（短哈希仍作正文展示，剪贴板里是全文）。
      // title 悬停说明从「显示原文」改为动作提示；剪贴板图标给出可点的视觉 affordance。
      React.createElement('div', { className: 'gp-cd-sec gp-cd-hashrow gp-hash-copy', onClick: () => { void copyFullHash() }, title: tr('copyHashTip') },
        React.createElement('span', { className: 'gp-cd-hash' }, short),
        icon('copy', 12)))
  }
  return React.createElement('div', {
    ref: popRef,
    className: 'gp-cd-pop',
    style: { transform: 'translate3d(' + left + 'px, ' + top + 'px, 0)', pointerEvents: hover ? 'auto' : 'none' },
    onMouseEnter,
    onMouseLeave
  }, inner)
}

function GitGraphView({ repo, onOpenDiff, diffSel }) {
  const [state, setState] = React.useState({ loading: true, entries: [], error: '', hasMore: true, loadingMore: false })
  // ref 范围（对齐 VS Code SCM Graph 的默认过滤）：'auto' = 当前分支 + 上游（默认，单线），
  // 'all' = 所有分支/标签。切换后从第一页整体重拉。
  const [view, setView] = React.useState('auto')
  const viewRef = React.useRef(view)
  viewRef.current = view
  const [hover, setHover] = React.useState(null)
  const [, bumpHover] = React.useReducer((c) => c + 1, 0)
  // 行内展开：手风琴式，expanded 为当前展开提交的 hash
  const [expanded, setExpanded] = React.useState(null)
  const [filesVer, bumpFiles] = React.useReducer((c) => c + 1, 0)
  const stateRef = React.useRef(state)
  stateRef.current = state
  const listRef = React.useRef(null)
  const hoverHashRef = React.useRef(null)
  const hideRef = React.useRef(null)
  const detailCache = React.useRef(new Map())
  // hash → {loading} | {files} | {error}：文件列表缓存（首次展开才请求）
  const filesCache = React.useRef(new Map())
  const expandedRef = React.useRef(null)
  expandedRef.current = expanded
  const ROWH = 26
  const PAGE = 200
  const FILEH = 26   // 展开区文件行行高（含内边距）
  const MAXVIS = 8   // 展开区可见文件数上限（超出转内部滚动）

  // ===== #3 历史视图页签：共用拉伸胶囊 =====
  const tabTrackRef = React.useRef(null)
  const tabPillRef = React.useRef(null)
  const tabAutoRef = React.useRef(null)
  const tabAllRef = React.useRef(null)
  const prevViewRef = React.useRef(null)

  React.useLayoutEffect(() => {
    const track = tabTrackRef.current
    const pill = tabPillRef.current
    const toBtn = view === 'auto' ? tabAutoRef.current : tabAllRef.current
    const prevV = prevViewRef.current
    const fromBtn = prevV === 'auto' ? tabAutoRef.current : prevV === 'all' ? tabAllRef.current : null
    prevViewRef.current = view
    if (!track || !pill || !toBtn) return
    if (!fromBtn) pill.style.clipPath = pillInsetFor(track, toBtn, 0, 5)
    else animateStretchyPill(track, pill, fromBtn, toBtn, { radius: 5, duration: 270 })
  }, [view])

  const loadPage = React.useCallback(async (skip, append, soft) => {
    if (append) setState((s) => ({ ...s, loadingMore: true }))
    else if (!soft) setState((s) => ({ ...s, loading: true, error: '' }))
    try {
      const r = await callRpc('log', { repoId: repo.id, skip, limit: PAGE, view })
      if (viewRef.current !== view) return // 切换视图后的迟到响应丢弃，避免旧视图数据盖掉新视图
      if (r && r.ok) {
        const list = append ? stateRef.current.entries.concat(r.entries || []) : (r.entries || [])
        setState({ loading: false, loadingMore: false, error: '', entries: list, hasMore: !!r.hasMore })
      } else setState((s) => ({ ...s, loading: false, loadingMore: false, error: (r && r.error) || tr('historyLoadFailed') }))
    } catch (e) { setState((s) => ({ ...s, loading: false, loadingMore: false, error: e && e.message ? e.message : String(e) })) }
  }, [repo.id, view])

  React.useEffect(() => { loadPage(0, false) }, [loadPage])

  // 视图切完首帧轻柔方向入场（跟随选中页签方向，不重影）
  const viewDirRef = React.useRef(0)
  React.useLayoutEffect(() => {
    const dir = viewDirRef.current
    if (!dir || state.loading || !listRef.current) return
    viewDirRef.current = 0
    if (prefersReducedMotion()) {
      safeAnimate(listRef.current, [{ opacity: 0 }, { opacity: 1 }], { duration: RM_DURATION, easing: 'ease' })
    } else {
      safeAnimate(listRef.current, [
        { opacity: 0, transform: 'translate3d(' + (dir * 14) + 'px, 0, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' }
      ], { duration: 240, easing: MOTION_EASE })
    }
  }, [state.loading, state.entries])

  // 写操作（commit/push/pull 等）后定向刷新历史：订阅 refreshTick，命中本仓库时
  // 静默重拉第一页（soft 模式不闪 loading）；滚动回顶部让新提交进入视口；
  // 清空悬停详情缓存（push 后远程 ref 位置变化，旧缓存的 refs 已过期）
  const s = useStore()
  const lastTickRef = React.useRef(s.refreshTick)
  React.useEffect(() => {
    if (s.refreshTick === lastTickRef.current) return
    lastTickRef.current = s.refreshTick
    if (s.lastOpRepoId != null && s.lastOpRepoId !== repo.id) return
    detailCache.current.clear()
    if (listRef.current) listRef.current.scrollTop = 0
    loadPage(0, false, true)
  }, [s.refreshTick, s.lastOpRepoId, repo.id, loadPage])

  // 可变行高：展开行 = ROWH + 展开区高度（文件列表载入前后不同）。
  // heights/tops 前缀和/可视窗口二分定位/触底分页，见 useVariableRows
  const expandedIdx = React.useMemo(() => state.entries.findIndex((e) => e.hash === expanded), [state.entries, expanded])
  const { heights, tops, win, syncWindow } = useVariableRows(state.entries, expandedIdx, filesCache, filesVer, listRef, stateRef, loadPage, ROWH, FILEH, MAXVIS)

  // ===== #7 提交行内展开零重叠同帧锁步（translateY + clip-path 同步，每帧满足 y_i + h_i === y_{i+1}） =====
  const accMapRef = React.useRef(new Map()) // hash → { cur, start, target, maxH }
  const accFramePRef = React.useRef(1)
  const accRafRef = React.useRef(0)
  const [, bumpAcc] = React.useReducer((c) => c + 1, 0)

  const targetRowHeight = React.useCallback((hash) => {
    if (!hash || hash !== expanded) return ROWH
    const d = filesCache.current.get(hash)
    const n = !d || d.loading || d.error || !d.files ? 1 : Math.min(d.files.length, MAXVIS)
    return ROWH + n * FILEH + 8
  }, [expanded])

  React.useEffect(() => () => {
    if (accRafRef.current) { cancelAnimationFrame(accRafRef.current); accRafRef.current = 0 }
  }, [])

  React.useLayoutEffect(() => {
    const map = accMapRef.current
    const keys = new Set(map.keys())
    if (expanded) keys.add(expanded)
    let changed = false
    keys.forEach((h) => {
      const prev = map.get(h)
      const start = prev ? prev.cur : ROWH
      const target = targetRowHeight(h)
      if (Math.abs(target - start) >= 0.5) changed = true
      map.set(h, { cur: start, start, target, maxH: Math.max(start, target) })
    })
    if (!changed) {
      map.forEach((v, k) => { if (v.target <= ROWH + 0.5) map.delete(k) })
      return
    }
    if (accRafRef.current) { cancelAnimationFrame(accRafRef.current); accRafRef.current = 0 }
    const rm = prefersReducedMotion()
    if (rm || typeof requestAnimationFrame !== 'function') {
      map.forEach((v, k) => {
        if (v.target <= ROWH + 0.5) map.delete(k)
        else { v.cur = v.target; v.start = v.target; v.maxH = v.target }
      })
      accFramePRef.current = 1
      bumpAcc()
      return
    }
    const t0 = nowMs()
    const DURATION = 265
    accFramePRef.current = 0
    bumpAcc()
    const tick = () => {
      const raw = Math.min(1, Math.max(0, (nowMs() - t0) / DURATION))
      const eased = easeFastOut(raw)
      accFramePRef.current = raw
      map.forEach((v) => { v.cur = v.start + (v.target - v.start) * eased })
      if (raw < 1) {
        bumpAcc()
        accRafRef.current = requestAnimationFrame(tick)
      } else {
        accRafRef.current = 0
        accFramePRef.current = 1
        map.forEach((v, k) => {
          if (v.target <= ROWH + 0.5) map.delete(k)
          else { v.cur = v.target; v.start = v.target; v.maxH = v.target }
        })
        bumpAcc()
      }
    }
    accRafRef.current = requestAnimationFrame(tick)
  }, [expanded, filesVer, targetRowHeight])

  // 滚动加载：到底部前 800px 预取下一页；数据追加后若仍靠近底部则继续加载；
  // tops 变化（展开/收起改变行高）后同样重算窗口
  React.useEffect(() => { syncWindow() }, [state.entries, state.hasMore, state.loading, state.loadingMore, syncWindow, tops])

  const graph = React.useMemo(() => computeGraph(state.entries), [state.entries])

  // 展开后若文件区超出视口底部则滚动补齐（文件列表异步载入后高度变化也会再校正一次）
  React.useEffect(() => {
    if (expandedIdx < 0) return
    const el = listRef.current
    if (!el) return
    const bottom = tops[expandedIdx] + (heights[expandedIdx] || ROWH)
    if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight
  }, [expandedIdx, tops, heights])

  // 悬停详情：离开行/弹层后短暂延迟关闭，滚动立即关闭
  const cancelHide = () => { if (hideRef.current) { hideRef.current(); hideRef.current = null } }
  const scheduleHide = () => {
    cancelHide()
    hideRef.current = getTimer().timeout(() => { hoverHashRef.current = null; setHover(null); hideRef.current = null }, 160)
  }
  const closeHover = () => { cancelHide(); if (hoverHashRef.current) { hoverHashRef.current = null; setHover(null) } }
  // 首次访问才请求的懒加载缓存（detail 与 files 共用模式）：守卫 → 置 loading →
  // RPC → 写结果 → 通知刷新；成功条目形状由 pick 决定，失败统一 { error }
  const ensureCached = (cache, hash, method, pick, onDone) => {
    if (cache.current.has(hash)) return
    cache.current.set(hash, { loading: true })
    callRpc(method, { repoId: repo.id, hash }).then((r) => {
      cache.current.set(hash, r && r.ok ? pick(r) : { loading: false, error: (r && r.error) || tr('loadFailed') })
      onDone()
    }).catch((e) => {
      cache.current.set(hash, { loading: false, error: e && e.message ? e.message : String(e) })
      onDone()
    })
  }
  // 提交详情：悬停行懒加载；载入完成且仍在悬停同一提交时刷新浮层
  const ensureDetail = (hash) => ensureCached(detailCache, hash, 'commitDetail', (r) => ({ loading: false, data: r }), () => { if (hoverHashRef.current === hash) bumpHover() })
  const showDetail = (hash, el, refs, short) => {
    cancelHide()
    const rect = el.getBoundingClientRect()
    hoverHashRef.current = hash
    setHover({ hash, top: rect.top, left: rect.left, refs: refs || '', short: short || '' })
    ensureDetail(hash)
  }

  // 行内展开的文件列表：首次展开才请求（bumpFiles 触发展开区行高重算）
  const ensureFiles = (hash) => ensureCached(filesCache, hash, 'commitFiles', (r) => ({ loading: false, files: r.files || [] }), bumpFiles)
  // 展开区点文件打开 diff 前先收起悬停明细：DiffDrawer 从面板左缘滑出、与浮层同处一片区域，
  // 且浮层 z-index 更高，不收起会盖在 diff 抽屉上
  const openDiffFromFiles = (repo, item, group) => { closeHover(); onOpenDiff(repo, item, group) }
  const toggleExpand = (hash) => {
    closeHover()
    const opening = expandedRef.current !== hash
    setExpanded((cur) => (cur === hash ? null : hash))
    if (opening) ensureFiles(hash)
  }

  // 根据活跃动画高度表实时计算每行纵坐标（仅 1~2 行有动态高度，全表前缀和 < 0.05ms）
  const accMap = accMapRef.current
  const frameP = accFramePRef.current
  const hasAnim = accMap.size > 0
  let liveTops = tops
  let liveTotal = tops[state.entries.length]
  if (hasAnim) {
    liveTops = new Array(state.entries.length + 1)
    liveTops[0] = 0
    for (let i = 0; i < state.entries.length; i++) {
      const ae = accMap.get(state.entries[i].hash)
      liveTops[i + 1] = liveTops[i] + (ae ? ae.cur : ROWH)
    }
    liveTotal = liveTops[state.entries.length]
  }

  const maxLane = graph.maxLane
  // 左缘留白 8px：保证 lane 0 的 HEAD 外环（含描边）完整落在视口内不被截断
  const X = (l) => 8 + l * 14
  const W = 8 + (maxLane + 1) * 14 + 6
  const MID = ROWH / 2
  const rows = []
  for (let i = win.first; i < win.last && i < state.entries.length; i++) {
    const e = state.entries[i]
    const lane = graph.rowLane[i]
    const merges = graph.rowMerge[i] || []
    const active = graph.rowActive[i] || []
    const isHead = /(^|,\s*)HEAD( -> |,|$)/.test(e.refs || '')
    const isOpen = i === expandedIdx
    const ae = accMap.get(e.hash)
    const curH = ae ? ae.cur : (heights[i] || ROWH)
    const renderH = ae ? ae.maxH : curH
    const showFiles = isOpen || (ae && ae.cur > ROWH + 0.5)
    const clipBottom = Math.max(0, renderH - curH)
    let filesStyle
    if (ae && frameP < 1) {
      if (ae.target < ae.start) {
        // 收起行：前 32% 内淡出，配合 clip-path 收缩零重影
        filesStyle = { opacity: Math.max(0, 1 - frameP / 0.32).toFixed(3), pointerEvents: 'none' }
      } else if (ae.target > ae.start) {
        // 展开行：空间打开后平滑淡入
        filesStyle = { opacity: Math.max(0, Math.min(1, (frameP - 0.25) / 0.65)).toFixed(3) }
      }
    }
    const els = []
    const skipVert = new Set()
    // 分支/合并连线：平滑 S 形贝塞尔曲线，在行的上/下边缘与竖线无缝衔接；
    // 展开行的下缘端点按 renderH 延伸，配合行外层 clip-path 裁切，动效全程不断线
    for (const m of merges) {
      const x1 = X(m), x2 = X(lane)
      if (graph.laneLast[m] === i) {
        // 该 lane 在本行汇入提交节点：从行顶弯入节点
        skipVert.add(m)
        els.push(React.createElement('path', { key: 'm' + m, d: 'M ' + x1 + ' -1 C ' + x1 + ' ' + (MID - 7) + ' ' + x2 + ' ' + (MID - 7) + ' ' + x2 + ' ' + MID, fill: 'none', stroke: laneColor(m), strokeWidth: 1.5, strokeLinecap: 'round' }))
      } else {
        // 从提交节点分出新 lane / 并入途经 lane：从节点弯向行底
        if (graph.laneSince[m] === i) skipVert.add(m)
        els.push(React.createElement('path', { key: 'm' + m, d: 'M ' + x2 + ' ' + MID + ' C ' + x2 + ' ' + (MID + 7) + ' ' + x1 + ' ' + (MID + 7) + ' ' + x1 + ' ' + (renderH + 1), fill: 'none', stroke: laneColor(m), strokeWidth: 1.5, strokeLinecap: 'round' }))
      }
    }
    // 垂直 lane 线：贯穿整行；根提交的 lane 止于节点；已由曲线接管的 lane 不再画竖线
    for (const l of active) {
      if (skipVert.has(l)) continue
      const y2 = l === lane && (e.parents || []).length === 0 ? MID : renderH + 1
      els.push(React.createElement('line', { key: 'v' + l, x1: X(l), y1: -1, x2: X(l), y2, stroke: laneColor(l), strokeWidth: 1.5, strokeLinecap: 'round' }))
    }
    // 提交节点：以背景色描边镂空穿过节点的连线
    els.push(React.createElement('circle', { key: 'd', cx: X(lane), cy: MID, r: 4, fill: laneColor(lane), stroke: 'var(--dsw-alias-bg-layer-1)', strokeWidth: 2 }))
    // HEAD 外环：紧贴内球的细空心环，外缘 5.9+0.7=6.6 < 左缘 8px
    if (isHead) els.push(React.createElement('circle', { key: 'h', cx: X(lane), cy: MID, r: 5.9, fill: 'none', stroke: laneColor(lane), strokeWidth: 1.4 }))
    // 行内只展示一个主要分支标签（当前分支高亮），远程分支等完整 refs 放入悬浮详情
    const refs = parseRefs(e.refs)
    const refEls = []
    const primary = refs.current || refs.branches[0] || refs.remotes[0]
    if (primary) refEls.push(React.createElement('span', { key: 'p', className: refs.current ? 'gp-grow-ref gp-grow-ref-cur' : 'gp-grow-ref' }, primary))
    refs.tags.forEach((t, ti) => refEls.push(React.createElement('span', { key: 't' + ti, className: 'gp-grow-ref gp-grow-ref-tag' }, t)))
    const subjectEl = React.createElement('span', { className: 'gp-grow-subject' }, e.subject)
    const refsEl = refEls.length > 0 ? React.createElement('span', { className: 'gp-grow-refs' }, refEls) : null
    // 行右侧小字（作者 · 日期）：默认关闭，由工具条最右端的日历按钮就地开关
    //（原先埋在「面板设置」里，离列表太远；这属于本视图的显示密度，就地切换更直接）。
    // 偏好写 localStorage（gp-graph-meta），重开面板后保持。
    const metaEl = s.showGraphMeta ? React.createElement('span', { className: 'gp-grow-meta' }, (e.author || '') + ' · ' + (e.date || '').slice(0, 10)) : null
    // 展开/收起过渡行：SVG 按 renderH 绘制并用 clipPath 与下移的兄弟行同帧锁步，杜绝任何文字重叠。
    const rowStyle = {
      top: 0,
      transform: 'translate3d(0, ' + liveTops[i].toFixed(2) + 'px, 0)',
      height: renderH + 'px',
      clipPath: clipBottom > 0.2 ? 'inset(0 0 ' + clipBottom.toFixed(2) + 'px 0)' : undefined
    }
    rows.push(React.createElement('div', {
      key: e.hash, className: 'gp-grow' + (isOpen ? ' gp-grow-sel' : ''), style: rowStyle,
      onClick: () => toggleExpand(e.hash),
      // 悬停弹明细对普通行与展开行一视同仁（展开行移入同样弹出，不因 isOpen 抑制）
      onMouseEnter: (ev) => { showDetail(e.hash, ev.currentTarget, e.refs, e.short) },
      onMouseLeave: scheduleHide
    },
      React.createElement('svg', { width: W, height: renderH, viewBox: '0 0 ' + W + ' ' + renderH, style: { display: 'block', flex: '0 0 auto' } }, els),
      showFiles
        ? React.createElement('div', { className: 'gp-grow-col' },
            React.createElement('div', { className: 'gp-grow-bar' }, subjectEl, refsEl, metaEl),
            React.createElement(CommitFilesPanel, { e, repo, filesCache, diffSel, onOpenDiff: openDiffFromFiles, style: filesStyle }))
        : null,
      showFiles ? null : subjectEl,
      showFiles ? null : refsEl,
      showFiles ? null : metaEl))
  }

  const body = state.loading ? React.createElement('div', { className: 'gp-empty' }, tr('loadingHistory')) :
    state.error ? React.createElement('div', { className: 'gp-empty' }, state.error) :
      state.entries.length === 0 ? React.createElement('div', { className: 'gp-empty' }, tr('emptyHistory')) :
        React.createElement('div', { className: 'gp-graph-scroll', ref: listRef, onScroll: () => { closeHover(); syncWindow() } },
          React.createElement('div', { style: { position: 'relative', height: liveTotal + (state.hasMore ? ROWH : 0) } },
            rows,
            state.loadingMore ? React.createElement('div', { className: 'gp-grow-more', style: { top: liveTotal, height: ROWH } }, React.createElement('span', { className: 'gp-spinner' }), tr('loadingMore')) : null))

  // 视图切换（当前分支 / 全部）：收起悬停与展开行后整体重拉
  const switchView = (v) => {
    if (v === view) return
    viewDirRef.current = v === 'all' ? 1 : -1
    closeHover()
    accMapRef.current.clear()
    setExpanded(null)
    setView(v)
  }
  // 行末「作者 · 日期」开关：图标按钮贴工具条最右侧（margin-left:auto），点击即翻转并落盘。
  // 只影响行渲染（全局偏好，其他仓库卡片的历史行会同步更新），不重拉数据——所以不需要
  // closeHover 之类的收尾动作。
  const metaOn = s.showGraphMeta
  const toggleMeta = () => {
    store.set((st) => ({ ...st, showGraphMeta: !st.showGraphMeta }))
    savePrefBool('gp-graph-meta', store.get().showGraphMeta) // set 之后再读：拿到的是新值
  }
  const metaTip = tr(metaOn ? 'graphMetaHideTip' : 'graphMetaShowTip')
  const bar = React.createElement('div', { className: 'gp-graph-bar' },
    React.createElement('div', { ref: tabTrackRef, className: 'gp-tab-track' },
      React.createElement('div', { ref: tabPillRef, className: 'gp-tab-pill', 'aria-hidden': true }),
      React.createElement('button', { ref: tabAutoRef, className: 'gp-graph-tab' + (view === 'auto' ? ' gp-graph-tab-on' : ''), title: tr('graphViewCurrentTip'), onClick: () => switchView('auto') }, tr('graphViewCurrent')),
      React.createElement('button', { ref: tabAllRef, className: 'gp-graph-tab' + (view === 'all' ? ' gp-graph-tab-on' : ''), title: tr('graphViewAllTip'), onClick: () => switchView('all') }, tr('graphViewAll'))),
    // 图标按钮（无文字）：title 是随态的动作提示，aria-label 用**稳定名字**——
    // toggle 按钮的名字不该随状态翻转（否则读屏念「隐藏…，已按下」自相矛盾），
    // 开关态交给 aria-pressed。激活态用品牌色 + 浅底，与「当前分支 / 全部」同款语言。
    React.createElement('button', {
      className: 'gp-graph-meta-btn' + (metaOn ? ' gp-graph-meta-on' : ''),
      title: metaTip, 'aria-label': tr('graphMetaLabel'), 'aria-pressed': metaOn,
      onClick: toggleMeta
    }, icon('calendar', 14)))

  // 悬停唤出的提交详情浮层（见 CommitDetailPop），可移入浮层内查看
  const pop = React.createElement(CommitDetailPop, { hover, detailCache, onMouseEnter: cancelHide, onMouseLeave: scheduleHide })

  return React.createElement('div', { className: 'gp-history-body' },
    React.createElement('div', { className: 'gp-graph-wrap' }, bar, body),
    pop)
}
export { GitGraphView }
