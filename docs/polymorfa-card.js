// Mintlify loads the note on every page. Keep it below the table of contents
// or dock it outside the article if Mintlify has no visible right rail.
;(function () {
  if (typeof window === 'undefined' || window.__polymorfaCard) return
  window.__polymorfaCard = true

  var HIDE_DAYS = 3 // days before a dismissed card shows again
  var DOCK_DELAY_MS = 4000 // the docked card waits this long before it appears

  var ID = 'pmf-card'
  var KEY_DISMISSED = 'polymorfa.baileys-card.dismissedAt'
  var NOTE = {
    en: {
      quote: '“For production, I built Polymorfa.”',
      role: 'Baileys maintainer and Polymorfa co-founder',
      body: 'Polymorfa is a managed WhatsApp API. It hosts your connections and keeps up with protocol changes for you.',
      shortBody: 'A managed WhatsApp API that hosts your connections.',
      action: 'Learn more',
      actionLabel: 'Learn more about Polymorfa',
      dismiss: 'Dismiss Rajeh\'s note',
      href: 'https://polymorfa.com/baileys?utm_source=baileys-wiki&utm_medium=docs&utm_campaign=note',
    },
    pt: {
      quote: '“Para produção, eu criei a Polymorfa.”',
      role: 'Mantém o Baileys e cofundou a Polymorfa',
      body: 'A Polymorfa é uma API gerenciada do WhatsApp. Ela hospeda suas conexões e acompanha as mudanças do protocolo para você.',
      shortBody: 'Uma API gerenciada do WhatsApp que hospeda suas conexões.',
      action: 'Saiba mais',
      actionLabel: 'Saiba mais sobre a Polymorfa',
      dismiss: 'Fechar o recado de Rajeh',
      href: 'https://polymorfa.com/pt-br/baileys?utm_source=baileys-wiki&utm_medium=docs&utm_campaign=note',
    },
  }

  var CROSS = '<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
  var ARROW = '<svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 18 18 6M6 6h12v12"/></svg>'

  function read(key) {
    try { return localStorage.getItem(key) } catch (e) { return null }
  }
  function write(key, value) {
    try { localStorage.setItem(key, value) } catch (e) {}
  }

  function lang() {
    var path = location.pathname.toLowerCase()
    return path === '/pt-br' || path.indexOf('/pt-br/') === 0 ? 'pt' : 'en'
  }

  function dismissed() {
    var at = Number(read(KEY_DISMISSED))
    return at > 0 && Date.now() - at < HIDE_DAYS * 864e5
  }

  var hidden = false // dismissed during this page view

  function dismiss() {
    write(KEY_DISMISSED, String(Date.now()))
    hidden = true
    var card = document.getElementById(ID)
    if (!card) return
    if (card.getAttribute('data-mode') === 'dock') {
      card.setAttribute('data-state', 'leaving')
      setTimeout(function () { card.remove() }, 200)
    } else card.remove()
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text) n.textContent = text
    return n
  }

  function build(l, mode) {
    var t = NOTE[l]
    var dock = mode === 'dock'
    var card = el('aside', 'pmf-card')
    card.id = ID
    card.setAttribute('data-lang', l)
    card.setAttribute('data-mode', mode)
    card.setAttribute('aria-labelledby', ID + '-title')

    var close = el('button', 'pmf-close')
    close.type = 'button'
    close.setAttribute('aria-label', t.dismiss)
    close.innerHTML = CROSS
    close.addEventListener('click', dismiss)
    card.appendChild(close)

    // Keep the repeated note out of search snippets for individual guides.
    var note = el('div', 'pmf-note')
    note.setAttribute('data-nosnippet', '')
    var title = el('h3', 'pmf-quote', t.quote)
    title.id = ID + '-title'
    note.appendChild(title)

    var author = el('div', 'pmf-author')
    var photo = el('img')
    photo.src = '/images/polymorfa/purpshell.jpg'
    photo.alt = ''
    photo.width = photo.height = dock ? 30 : 36
    var byline = el('p')
    byline.appendChild(el('strong', null, dock ? 'Rajeh' : 'Rajeh (@purpshell)'))
    byline.appendChild(document.createTextNode((dock && l === 'en' ? ', ' : ' ') + t.role))
    author.append(photo, byline)
    note.appendChild(author)
    note.appendChild(el('p', 'pmf-body', dock ? t.shortBody : t.body))

    var cta = el('a', 'pmf-cta', t.action)
    cta.href = t.href
    cta.target = '_blank'
    cta.rel = 'noopener noreferrer'
    cta.setAttribute('aria-label', t.actionLabel)
    cta.insertAdjacentHTML('beforeend', ARROW)
    note.appendChild(cta)
    card.appendChild(note)

    card.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault()
        dismiss()
      }
    })
    return card
  }

  function find(item, id) {
    return document.querySelector('[data-layout-item="' + item + '"]') || document.getElementById(id)
  }

  function visible(n) {
    return !!n && n.getClientRects().length > 0
  }

  // The right column next to "On this page", or null when it isn't on screen.
  function sideSlot() {
    var side = find('right-rail', 'content-side-layout')
    var toc = find('table-of-contents', 'table-of-contents-layout')
    while (toc && side && toc.parentElement !== side) toc = toc.parentElement
    if (side && toc && visible(side) && visible(toc)) return { parent: side, anchor: toc }
    return null
  }

  var dockTimer = null
  var scheduled = false

  function clearDockTimer() {
    if (dockTimer) clearTimeout(dockTimer)
    dockTimer = null
  }

  function ensure() {
    scheduled = false
    try {
      var card = document.getElementById(ID)
      if (hidden || dismissed()) {
        clearDockTimer()
        if (card) card.remove()
        return
      }
      var l = lang()
      if (card && card.getAttribute('data-lang') !== l) {
        card.remove()
        card = null
      }

      var slot = sideSlot()
      if (slot) {
        clearDockTimer()
        if (card && card.getAttribute('data-mode') !== 'side') {
          card.remove()
          card = null
        }
        if (!card) card = build(l, 'side')
        if (card.previousElementSibling !== slot.anchor) {
          slot.parent.insertBefore(card, slot.anchor.nextSibling)
        }
        return
      }

      // Docked card on <body>, outside Mintlify's React tree.
      if (card && card.getAttribute('data-mode') === 'dock') return
      if (card) card.remove()
      if (dockTimer) return
      dockTimer = setTimeout(function () {
        dockTimer = null
        try {
          if (hidden || dismissed() || sideSlot() || document.getElementById(ID)) return
          var dock = build(lang(), 'dock')
          dock.setAttribute('data-state', 'entering')
          document.body.appendChild(dock)
          requestAnimationFrame(function () {
            requestAnimationFrame(function () { dock.setAttribute('data-state', 'shown') })
          })
        } catch (e) {}
      }, DOCK_DELAY_MS)
    } catch (e) {}
  }

  function schedule() {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(ensure)
  }

  function start() {
    try {
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true })
      window.addEventListener('resize', schedule)
      window.addEventListener('popstate', schedule)
      window.addEventListener('mintlify:navigate', schedule)
      schedule()
    } catch (e) {}
  }

  // Wait for React to hydrate before touching its tree.
  if (document.readyState === 'complete') setTimeout(start, 300)
  else window.addEventListener('load', function () { setTimeout(start, 300) })
})()
