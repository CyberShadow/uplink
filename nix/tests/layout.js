({ outline = false, witnesses = null } = {}) => {
  const violations = [], targets = [], outlined = new Set()
  const counts = { I1a: 1, I1b: 0, I1c: 0, I2: 0, I3: 0, I4: 0, I5: 0, I6: 0 }
  const cohorts = []
  const styles = new Map()
  const css = el => {
    if (!styles.has(el)) styles.set(el, getComputedStyle(el))
    return styles.get(el)
  }
  const rendersBox = el => el.checkVisibility()
  function visible(el, owner = el) {
    if (!rendersBox(owner) || css(el).visibility !== 'visible') return false
    for (let parent = el; parent; parent = parent.parentElement) {
      if (css(parent).opacity === '0') return false
    }
    return true
  }
  const box = el => el.getBoundingClientRect()
  const describe = (el, value = el.textContent) => ({
    tag: el.localName, role: el.getAttribute('role'), label: el.getAttribute('aria-label'),
    className: el.getAttribute('class') ?? '', text: value.trim().replace(/\s+/g, ' ').slice(0, 40),
  })
  function mark(el) {
    while (!rendersBox(el)) el = el.parentElement
    outlined.add(el)
  }
  const report = (invariant, el, detail, rect = box(el)) => {
    violations.push({ invariant, element: describe(el), rect, detail })
    mark(el)
  }
  const scroll = value => value === 'auto' || value === 'scroll'
  const hidden = value => value === 'hidden' || value === 'clip'
  const positioned = el => rendersBox(el) && css(el).position !== 'static'
  const transformed = style => ['transform', 'translate', 'rotate', 'scale'].some(property => style[property] !== 'none')
  function containingBlock(el, fixed) {
    if (!rendersBox(el)) return false
    const style = css(el)
    return (!fixed && positioned(el)) || transformed(style) || style.filter !== 'none' ||
      style.perspective !== 'none' || /\b(layout|paint|strict|content)\b/.test(style.contain) ||
      style.willChange.split(',').some(property => ['transform', 'filter', 'perspective', 'contain'].includes(property.trim()))
  }
  const topLayer = el => el.matches('dialog:modal, :popover-open')
  function layer(el) {
    for (let parent = el; parent; parent = parent.parentElement) {
      if (rendersBox(parent) && (css(parent).position === 'fixed' ||
          (positioned(parent) && css(parent).zIndex !== 'auto') || topLayer(parent))) return parent
    }
    return document
  }
  const checkedTransforms = new Set()
  function checkTransforms(el) {
    for (let parent = el; parent && !checkedTransforms.has(parent); parent = parent.parentElement) {
      if (!rendersBox(parent)) continue
      const style = css(parent)
      const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
      const scale = style.scale === 'none' ? [1] : style.scale.split(' ').map(Number)
      if (!matrix.is2D || matrix.b !== 0 || matrix.c !== 0 || matrix.a <= 0 || matrix.d <= 0 ||
          style.rotate !== 'none' || scale.length > 2 || scale.some(value => !(value > 0))) {
        const { tag, label, className } = describe(parent)
        throw new Error(`Unsupported layout transform on ${tag}#${parent.id} [aria-label="${label}"] class="${className}"`)
      }
      checkedTransforms.add(parent)
    }
  }
  function clip(rect, el, { contents = true, scrollContainers = true, onHorizontalClip } = {}) {
    const clips = value => hidden(value) || (scrollContainers && scroll(value))
    let { left, right, top, bottom } = rect
    let permanentTop = top, permanentBottom = bottom
    for (let parent = el; parent;) {
      const style = css(parent)
      const rendered = rendersBox(parent)
      if (rendered && (contents || parent !== el) && style.display !== 'inline' &&
          (clips(style.overflowX) || clips(style.overflowY))) {
        checkTransforms(parent)
        const outer = box(parent)
        const scaleX = parent.offsetWidth ? outer.width / parent.offsetWidth : 1
        const scaleY = parent.offsetHeight ? outer.height / parent.offsetHeight : 1
        const x = outer.left + parent.clientLeft * scaleX
        const y = outer.top + parent.clientTop * scaleY
        if (clips(style.overflowX)) {
          const edge = x + parent.clientWidth * scaleX
          if (onHorizontalClip && hidden(style.overflowX) && left < right) {
            onHorizontalClip(parent, left, Math.min(right, x))
            onHorizontalClip(parent, Math.max(left, edge), right)
          }
          left = Math.max(left, x)
          right = Math.min(right, edge)
        }
        if (clips(style.overflowY)) {
          top = Math.max(top, y)
          const edge = y + parent.clientHeight * scaleY
          bottom = Math.min(bottom, edge)
          if (hidden(style.overflowY)) {
            permanentTop = Math.max(permanentTop, y)
            permanentBottom = Math.min(permanentBottom, edge)
          }
        }
      }
      if (rendered && topLayer(parent)) break
      parent = parent.parentElement
      if (rendered && ['absolute', 'fixed'].includes(style.position)) {
        while (parent && !containingBlock(parent, style.position === 'fixed')) parent = parent.parentElement
        if (parent) checkTransforms(parent)
      }
    }
    return { left, right, top, bottom, x: left, y: top,
      width: Math.max(0, right - left), height: Math.max(0, bottom - top),
      permanentHeight: Math.max(0, permanentBottom - permanentTop) }
  }

  function sizeBox(el, bounds = box(el)) {
    // Scrolling can reveal the rest of a target or a coverage witness.
    const { permanentHeight, ...rect } = clip(bounds, el, { contents: false, scrollContainers: false })
    return rect.width && rect.height ? rect : null
  }

  function clippedVisibleBox(el, bounds = box(el)) {
    const { left, right, top, bottom } = clip(bounds, el, { contents: false })
    const visibleBox = {
      left: Math.max(0, left), right: Math.min(innerWidth, right),
      top: Math.max(0, top), bottom: Math.min(innerHeight, bottom),
    }
    return visibleBox.left < visibleBox.right && visibleBox.top < visibleBox.bottom ? visibleBox : null
  }

  if (witnesses !== null) return witnesses.map(el => visible(el) && sizeBox(el) !== null)

  const elements = [...document.querySelectorAll('*')]
  const visibleElements = elements.filter(el => visible(el))
  const root = document.scrollingElement
  if (root.scrollWidth > innerWidth) report('I1a', root, { scrollWidth: root.scrollWidth, innerWidth })
  for (const el of visibleElements) {
    const style = css(el)
    if (scroll(style.overflowX)) {
      counts.I1b++
      // The week grid scrolls on both axes by design: seven days of at least
      // 88 px each. On a phone the calendar opens in day view (SPEC §10.2).
      if (el.scrollWidth > el.clientWidth + 1 && !hidden(style.overflowY) &&
          !el.matches('section[aria-label=Calendar] [class*=week]')) {
        report('I1b', el, {
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          overflowX: style.overflowX, overflowY: style.overflowY,
        })
      }
    }
    if (style.position === 'fixed') {
      counts.I1c++
      const rect = box(el)
      if (rect.left < -1 || rect.right > innerWidth + 1) report('I1c', el, { innerWidth }, rect)
    }
  }

  function children(el) {
    return [...el.childNodes].flatMap(node => {
      if (node.nodeType === Node.TEXT_NODE && node.data.trim()) return [node]
      if (!(node instanceof Element) || css(node).display === 'none') return []
      if (css(node).display === 'contents') return children(node)
      return visible(node) ? [node] : []
    })
  }
  function textRects(node) {
    const range = document.createRange()
    range.selectNodeContents(node)
    return [...range.getClientRects()].filter(rect => rect.width && rect.height)
  }
  for (const el of elements) {
    if (!rendersBox(el) || !['grid', 'inline-grid'].includes(css(el).display) || css(el).gridTemplateAreas === 'none') continue
    for (const item of children(el)) {
      if (item instanceof Element) {
        if (['fixed', 'absolute'].includes(css(item).position)) continue
        counts.I3++
        const { gridRowStart, gridColumnStart } = css(item)
        if (gridRowStart === 'auto' && gridColumnStart === 'auto') {
          report('I3', item, { grid: describe(el), areas: css(el).gridTemplateAreas })
        }
      } else {
        if (!visible(item.parentElement, el)) continue
        const [rect] = textRects(item)
        if (!rect) continue
        counts.I3++
        report('I3', item.parentElement, { anonymous: item.data, grid: describe(el) }, rect)
      }
    }
  }

  const fragments = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode, el = node.parentElement
    if (!node.data.trim()) continue
    let owner = el
    while (owner && ['inline', 'contents'].includes(css(owner).display)) owner = owner.parentElement
    if (!owner || !visible(el, owner)) continue
    const rects = textRects(node)
    if (!rects.length) continue
    counts.I2++
    const bounds = box(owner)
    const textLayer = layer(el)
    const outside = (left, right) => Math.min(right, bounds.left) - left > 1 ||
      right - Math.max(left, bounds.right) > 1
    const detail = { text: describe(el, node.data).text, box: describe(owner) }
    for (const rect of rects) {
      const cutters = new Set()
      const { left, right, top, bottom, width, permanentHeight } = clip(rect, el, {
        onHorizontalClip(parent, from, to) {
          if (outside(from, to) && css(parent).textOverflow !== 'ellipsis' && css(owner).textOverflow !== 'ellipsis') {
            cutters.add(parent)
          }
        },
      })
      if (width && permanentHeight && outside(left, right)) {
        report('I2', el, { kind: 'spill', ...detail, clipper: null }, rect)
      }
      if (permanentHeight) {
        for (const cutter of cutters) {
          report('I2', el, { kind: 'cut', ...detail, clipper: describe(cutter) }, rect)
        }
      }
      if (left < right && top < bottom) fragments.push({ node, left, right, top, bottom, layer: textLayer })
    }
  }
  counts.I4 = fragments.length
  fragments.sort((a, b) => a.top - b.top)
  for (const [index, a] of fragments.entries()) {
    for (let i = index + 1; i < fragments.length && fragments[i].top < a.bottom - 2; i++) {
      const b = fragments[i]
      if (a.layer !== b.layer) continue
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (a.node !== b.node && width > 2 && height > 2) {
        const other = b.node.parentElement
        report('I4', a.node.parentElement, {
          text: describe(a.node.parentElement, a.node.data).text,
          other: describe(other, b.node.data), width, height,
        }, { x: Math.max(a.left, b.left), y: Math.max(a.top, b.top), width, height })
        mark(other)
      }
    }
  }

  for (const list of elements.filter(el => rendersBox(el) && el.matches('[role=listbox]'))) {
    const groups = new Map()
    for (const row of list.querySelectorAll('[role=option]')) {
      if (!rendersBox(row) || row.closest('[role=listbox]') !== list) continue
      const cells = children(row).flatMap(cell => {
        if (!(cell instanceof Element)) return []
        const rect = box(cell)
        if (!rect.width || !rect.height ||
            (!cell.textContent.trim() && !cell.matches('img,svg,input') && !cell.querySelector('img,svg,input'))) return []
        return [{ key: [cell.localName, cell.classList.item(0)].filter(Boolean).join('.'), rect }]
      }).sort((a, b) => a.rect.top - b.rect.top)
      if (!cells.length) continue
      counts.I5++
      const lines = []
      for (const { key, rect } of cells) {
        const line = lines.find(line => line.top < rect.bottom - 1 && line.bottom > rect.top + 1)
        if (line) {
          line.top = Math.max(line.top, rect.top)
          line.bottom = Math.min(line.bottom, rect.bottom)
          line.keys.push(key)
        } else lines.push({ top: rect.top, bottom: rect.bottom, keys: [key] })
      }
      const key = JSON.stringify([...new Set(cells.map(cell => cell.key))].sort())
      const signature = JSON.stringify(lines.map(line => line.keys.sort()))
      if (!groups.has(key)) groups.set(key, new Map())
      const variants = groups.get(key)
      if (!variants.has(signature)) variants.set(signature, [])
      variants.get(signature).push(row)
    }
    for (const variants of groups.values()) {
      const [[majority, rows], ...minorities] = [...variants].sort((a, b) => b[1].length - a[1].length)
      const size = rows.length + minorities.reduce((n, [, other]) => n + other.length, 0)
      cohorts.push(size)
      if (rows.length * 2 <= size) continue
      for (const [signature, other] of minorities) {
        for (const row of other) report('I5', row, { signature: JSON.parse(signature), majority: JSON.parse(majority) })
      }
    }
  }

  const selector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, ' +
    '[role=button], [role=checkbox], [role=switch], [role=tab], [role=menuitem]'
  const candidates = visibleElements.filter(el => el.matches(selector) &&
    !el.matches(':disabled,[role=option]') && !el.closest('[aria-disabled=true],[inert]') &&
    !(el.matches('a[href]') && css(el).display === 'inline' &&
      [...el.parentNode.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.data.trim())))
    .flatMap(el => {
      const bounds = box(el)
      const rect = sizeBox(el, bounds)
      if (!rect) return []
      const visibleBox = clippedVisibleBox(el, bounds)
      if (!visibleBox) return []
      return [{ el, rect, visibleBox, layer: layer(el), x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
        size24: rect.width >= 24 && rect.height >= 24 }]
    })
  counts.I6 = candidates.length
  for (const target of candidates) {
    const { el, rect, x, y, size24 } = target
    const { width, height } = rect
    const blockers = size24 ? [] : candidates.filter(other => {
      if (other === target || other.layer !== target.layer) return false
      if (!other.size24 && Math.hypot(x - other.x, y - other.y) < 24) return true
      // A tap can only hit the part of the other target that's on screen.
      const b = other.visibleBox
      const dx = Math.max(b.left - x, x - b.right, 0), dy = Math.max(b.top - y, y - b.bottom, 0)
      return Math.hypot(dx, dy) < 12
    })
    const detail = {
      width, height, wcag: size24 || blockers.length === 0, size24,
      atLeastOne40: width >= 40 || height >= 40,
      both40: width >= 40 && height >= 40, both44: width >= 44 && height >= 44,
      blockers: blockers.map(other => describe(other.el)),
    }
    targets.push({ element: describe(el), rect, ...detail })
    if (!detail.wcag) report('I6', el, detail, rect)
  }
  if (outline) {
    let mark = 'first'
    for (const el of outlined) {
      el.setAttribute('data-layout-violation', mark)
      mark = ''
    }
  }
  return { violations, counts: { ...counts, cohorts }, targets }
}
