/* A search box at the top of the sidebar. The theme only shows a small icon in the top bar below 1500 px.
   It opens Mintlify's own search. */
;(function () {
  if (window.__sidebarSearch) return
  window.__sidebarSearch = true
  var ID = 'sidebar-search'
  var MAC = /Mac|iPhone|iPad/.test(navigator.platform)
  var scheduled = false

  function ensure() {
    scheduled = false
    var entry = document.getElementById('search-bar-entry')
    var nav = document.getElementById('navigation-items')
    var box = document.getElementById(ID)
    if (!entry || !nav || !nav.parentElement) return
    var text = /^\/pt-BR(\/|$)/.test(location.pathname) ? 'Buscar' : 'Search'
    if (!box) {
      box = document.createElement('button')
      box.id = ID
      box.type = 'button'
      box.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg><span></span><kbd aria-hidden="true"></kbd>'
      box.lastChild.textContent = MAC ? '⌘K' : 'Ctrl K'
      box.addEventListener('click', function () {
        var b = document.getElementById('search-bar-entry')
        if (b) b.click()
      })
    }
    var label = box.querySelector('span')
    if (label.textContent !== text) label.textContent = text
    if (box.nextElementSibling !== nav) nav.parentElement.insertBefore(box, nav)
  }

  function schedule() {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(ensure)
  }

  function start() {
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true })
    schedule()
  }

  // Wait for React to hydrate before touching its tree.
  if (document.readyState === 'complete') setTimeout(start, 300)
  else window.addEventListener('load', function () { setTimeout(start, 300) })
})()
