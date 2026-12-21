// Polymorfa Builders Program card. Mintlify loads this file on every page.
// Wide screens: in the right column, below "On this page".
// Narrow screens, or pages without that column: a card docked at the bottom of the screen.
// It follows the Polymorfa promotion card (wordmark, headline, benefits, note, one action)
// and never throws. If Mintlify's layout changes, the card falls back to the dock or stays hidden.
;(function () {
  if (typeof window === 'undefined' || window.__polymorfaCard) return
  window.__polymorfaCard = true

  var PLACEMENT = 'below' // 'above' or 'below' the table of contents
  var HIDE_DAYS = 3 // days before a dismissed card shows again
  var DOCK_DELAY_MS = 4000 // the docked card waits this long before it appears

  var ID = 'pmf-card'
  var KEY_DISMISSED = 'polymorfa.baileys-card.dismissedAt'
  var UTM = 'utm_source=baileys.wiki&utm_medium=docs&utm_campaign=card-'

  var OFFER = {
    key: 'builders',
    en: {
      title: 'Polymorfa Builders Program',
      headline: 'Build your WhatsApp product on Polymorfa for a whole month, for free.',
      benefits: ['Weekly video calls with the library maintainers', 'Your own Slack channel with our team', 'Unlimited usage and add-ons all month', 'Hands-on help shipping your workflow'],
      byline: 'Brought to you by @purpshell and @jlucaso1',
      note: '10 to 20 teams per cohort.',
      action: 'Apply',
      href: 'https://www.polymorfa.com/builders',
    },
    pt: {
      title: 'Programa Polymorfa Builders',
      headline: 'Construa seu produto de WhatsApp na Polymorfa por um mês inteiro, de graça.',
      benefits: ['Chamadas semanais por vídeo com os mantenedores das bibliotecas', 'Seu próprio canal no Slack com nossa equipe', 'Uso e add-ons ilimitados durante o mês', 'Ajuda prática para lançar seu fluxo de trabalho'],
      byline: 'Feito por @purpshell e @jlucaso1',
      note: 'De 10 a 20 equipes por turma.',
      action: 'Inscreva-se',
      href: 'https://www.polymorfa.com/pt-br/builders',
    },
  }

  var DISMISS = { en: 'Dismiss offer', pt: 'Dispensar oferta' }

  var CROSS = '<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
  var CHECK = '<svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
  var ARROW = '<svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>'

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

  function href(t) {
    return t.href + (t.href.indexOf('?') < 0 ? '?' : '&') + UTM + OFFER.key
  }

  // Text with @handles turned into GitHub profile links.
  function withHandles(text) {
    var span = el('span')
    var parts = text.split(/(@[A-Za-z0-9-]+)/)
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue
      if (parts[i].charAt(0) === '@') {
        var a = el('a', 'pmf-handle', parts[i])
        a.href = 'https://github.com/' + parts[i].slice(1)
        a.target = '_blank'
        a.rel = 'noopener'
        span.appendChild(a)
      } else span.appendChild(document.createTextNode(parts[i]))
    }
    return span
  }

  function build(l) {
    var t = OFFER[l]
    var card = el('section', 'pmf-card')
    card.id = ID
    card.setAttribute('data-lang', l)
    card.setAttribute('aria-labelledby', ID + '-title')

    var head = el('div', 'pmf-heading')
    var brand = el('div', 'pmf-brand')
    brand.appendChild(el('span', 'pmf-wordmark'))
    var title = el('h3', 'pmf-sr', t.title)
    title.id = ID + '-title'
    brand.appendChild(title)
    brand.appendChild(el('p', 'pmf-headline', t.headline))
    head.appendChild(brand)
    var close = el('button', 'pmf-close')
    close.type = 'button'
    close.setAttribute('aria-label', DISMISS[l])
    close.innerHTML = CROSS
    close.addEventListener('click', dismiss)
    head.appendChild(close)
    card.appendChild(head)

    var by = el('p', 'pmf-byline')
    var faces = el('span', 'pmf-faces')
    faces.setAttribute('aria-hidden', 'true')
    var handles = t.byline.match(/@[A-Za-z0-9-]+/g) || []
    for (var h = 0; h < handles.length; h++) {
      var img = el('img', 'pmf-face')
      img.src = '/images/polymorfa/' + handles[h].slice(1) + '.jpg'
      img.alt = ''
      img.width = 24
      img.height = 24
      faces.appendChild(img)
    }
    by.appendChild(faces)
    by.appendChild(withHandles(t.byline))
    card.appendChild(by)

    var list = el('ul', 'pmf-benefits')
    for (var i = 0; i < t.benefits.length; i++) {
      var li = el('li', 'pmf-benefit')
      li.innerHTML = CHECK + '<span></span>'
      li.lastChild.textContent = t.benefits[i]
      list.appendChild(li)
    }
    card.appendChild(list)
    card.appendChild(el('p', 'pmf-note', t.note))

    var cta = el('a', 'pmf-cta')
    cta.href = href(t)
    cta.target = '_blank'
    cta.rel = 'noopener'
    cta.setAttribute('aria-label', t.action + ': ' + t.title)
    cta.innerHTML = '<span></span>' + ARROW
    cta.firstChild.textContent = t.action
    card.appendChild(cta)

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
        if (!card) {
          card = build(l)
          card.setAttribute('data-mode', 'side')
        }
        var placed = card.parentElement === slot.parent &&
          (PLACEMENT === 'above' ? card.nextElementSibling === slot.anchor : card.previousElementSibling === slot.anchor)
        if (!placed) slot.parent.insertBefore(card, PLACEMENT === 'above' ? slot.anchor : slot.anchor.nextSibling)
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
          var dock = build(lang())
          dock.setAttribute('data-mode', 'dock')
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
