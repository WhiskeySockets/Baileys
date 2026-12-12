// Adds the latest Baileys version to the Advent banner link ("View today's release: v7.1.1")
// and the Polymorfa symbol before the banner text.
// The banner itself lives in docs.json; without this script the link still opens the latest release.
;(function () {
  if (typeof window === 'undefined' || window.__baileysAdventBanner) return
  window.__baileysAdventBanner = true

  var LATEST = 'https://github.com/WhiskeySockets/Baileys/releases/latest'
  var KEY = 'baileys.advent.latest'
  var version = null

  function cached() {
    try {
      var v = JSON.parse(sessionStorage.getItem(KEY) || 'null')
      if (v && Date.now() - v.at < 15 * 60e3) return v.version
    } catch (e) {}
    return null
  }

  function addSymbol() {
    var banner = document.getElementById('banner')
    var p = banner && banner.querySelector('p')
    if (!p) {
      var a = document.querySelector('a[href*="utm_campaign=advent"]')
      p = a && a.closest('p')
    }
    if (!p || p.querySelector('.advent-symbol')) return
    var icon = document.createElement('span')
    icon.className = 'advent-symbol'
    icon.setAttribute('aria-hidden', 'true')
    p.insertBefore(icon, p.firstChild)
  }

  function apply() {
    addSymbol()
    if (!version) return
    var links = document.querySelectorAll('a[href="' + LATEST + '"], a[data-advent-release]')
    for (var i = 0; i < links.length; i++) {
      var a = links[i]
      if (!a.hasAttribute('data-advent-release')) a.setAttribute('data-advent-release', a.textContent.trim())
      var text = a.getAttribute('data-advent-release') + ': v' + version
      if (a.textContent !== text) a.textContent = text
      var href = 'https://github.com/WhiskeySockets/Baileys/releases/tag/v' + version
      if (a.getAttribute('href') !== href) a.setAttribute('href', href)
    }
  }

  function load() {
    version = cached()
    if (version) return apply()
    fetch('https://registry.npmjs.org/baileys/latest')
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (pkg) {
        if (!pkg || !/^\d+\.\d+\.\d+$/.test(pkg.version)) return
        version = pkg.version
        try { sessionStorage.setItem(KEY, JSON.stringify({ version: version, at: Date.now() })) } catch (e) {}
        apply()
      })
      .catch(function () {})
  }

  var queued = false
  function schedule() {
    if (queued) return
    queued = true
    requestAnimationFrame(function () { queued = false; apply() })
  }

  function start() {
    addSymbol()
    load()
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
