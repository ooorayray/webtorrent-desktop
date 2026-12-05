// The custom picture-in-picture window: a small, frameless, always-on-top
// window (opened with window.open, set up in main/windows/main.js) that the
// player is rendered into with a React portal, full controls and all.
//
// It's the same renderer, so the player's code runs as usual. It just has to
// look for its elements in this window's document: see getDocument().

module.exports = {
  open,
  close,
  isOpen,
  getDocument,
  getRoot
}

const { ipcRenderer } = require('electron')

const FRAME_NAME = 'webtorrent-pip' // Recognized by the main process
const DEFAULT_WIDTH = 480
const MARGIN = 24
const DRAG_THRESHOLD = 4 // px: moving less than this is a click, not a drag

let pipWindow = null
let root = null

function isOpen () {
  return !!pipWindow && !pipWindow.closed
}

// The document the player lives in: the PiP window's while it's open
function getDocument () {
  return isOpen() ? pipWindow.document : document
}

function getRoot () {
  return isOpen() ? root : null
}

// Opens the window, sized to the video. Callbacks:
//   onKeydown(e): a key pressed in the window
//   onClosed(): the window was closed other than by close() (eg. Alt+F4)
//   onDoubleClick(): the video was double-clicked
function open ({ aspectRatio, onKeydown, onClosed, onDoubleClick }) {
  if (isOpen()) return pipWindow
  const ratio = aspectRatio > 0 ? aspectRatio : 16 / 9
  const width = DEFAULT_WIDTH
  const height = Math.round(width / ratio)
  const left = window.screen.availLeft + window.screen.availWidth - width - MARGIN
  const top = window.screen.availTop + window.screen.availHeight - height - MARGIN

  const win = window.open('', FRAME_NAME,
    `width=${width},height=${height},left=${left},top=${top}`)
  if (!win) throw new Error('Could not open the picture-in-picture window')
  pipWindow = win

  const css = new URL('main.css', document.baseURI).href
  const doc = win.document
  doc.open()
  doc.write('<!doctype html><html><head><meta charset="utf-8"><title>WebTorrent</title>' +
    `<link rel="stylesheet" href="${css}"></head>` +
    `<body class="pip-window"><div class="app is-${process.platform}"><div id="pip-root"></div></div></body></html>`)
  doc.close()
  root = doc.getElementById('pip-root')

  ipcRenderer.send('setPipAspectRatio', ratio)

  win.addEventListener('keydown', (e) => {
    if (onKeydown && onKeydown(e)) e.preventDefault()
  })
  win.addEventListener('beforeunload', () => {
    if (pipWindow !== win) return // Closed by close()
    pipWindow = null
    root = null
    if (onClosed) onClosed()
  })
  setUpDragging(win, onDoubleClick)
  return win
}

function close () {
  const win = pipWindow
  pipWindow = null
  root = null
  if (win && !win.closed) win.close()
}

// Like native picture-in-picture: drag the video to move the window. A
// press that doesn't move is still a click (play/pause).
// The main process moves it (setPosition): window.moveTo() also sets the
// size, counting the frameless window's invisible resize borders, so each
// move made it bigger (Electron 45).
function setUpDragging (win, onDoubleClick) {
  const doc = win.document
  let drag = null
  let dragged = false

  doc.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !e.target.closest('.letterbox')) return
    drag = { x: e.screenX, y: e.screenY }
    dragged = false
    ipcRenderer.send('pipDragStart')
  }, true)
  doc.addEventListener('mousemove', (e) => {
    if (!drag) return
    if (!(e.buttons & 1)) { // Released outside the window
      drag = null
      return
    }
    const dx = e.screenX - drag.x
    const dy = e.screenY - drag.y
    if (!dragged && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return
    dragged = true
    ipcRenderer.send('pipDragMove', dx, dy)
  }, true)
  doc.addEventListener('mouseup', () => {
    drag = null
  }, true)
  // A drag isn't a click
  doc.addEventListener('click', (e) => {
    if (dragged) {
      e.stopPropagation()
      dragged = false
    }
  }, true)
  doc.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.letterbox')) return
    e.stopPropagation() // Not the player's own double-click (fullscreen)
    if (onDoubleClick) onDoubleClick()
  }, true)
}
