// Plays video with libmpv (Preferences > Playback, experimental): the formats
// Chromium can't play, without FFmpeg, at full quality, decoded and drawn on
// the graphics card, with the file's own subtitles.
//
// mpv runs in the main process (see main/mpv.js), and draws in a window under
// this page. The player has an empty element where the video goes: see attach,
// its ref. That part of the page is made see-through (the mpv-* classes, in
// main.css), and the main process is told where it is.
//
// Same interface as frame-player.js: one player at a time (getActive).

module.exports = {
  create,
  getActive,
  attach,
  closeAll,
  getStatus,
  canPlay
}

const { ipcRenderer } = require('electron')

const PipWindow = require('./pip-window')

let active = null
let element = null
let nextId = 1

ipcRenderer.on('mpvEvent', (e, id, type, value) => {
  if (active && active.id === id) active.onEvent(type, value)
})

// { supported, ready, path, defaultPath }: see main/mpv.js
function getStatus (prefs) {
  return ipcRenderer.sendSync('mpvStatus', prefs.mpvPath || null)
}

function canPlay (prefs) {
  if (!prefs.mpv) return false
  const status = getStatus(prefs)
  return status.ready && !!status.path
}

// callbacks: { onReady, onTracks, onTimeUpdate, onStalled, onEnded, onError }
function create (options, callbacks) {
  closeAll()
  active = new MpvPlayer(options, callbacks)
  return active
}

function getActive () {
  return active
}

// The ref of the element the video goes in: called with null when it's
// unmounted (it moves to another window and back, or goes away when casting)
function attach (el) {
  element = el
  if (!active) return
  active.follow()
  // Gone for good: casting, or playing in VLC. (The player unpauses it when
  // it's back: see renderMpvVideo)
  const player = active
  if (!el) setTimeout(() => { if (!element) player.setPaused(true) }, 500)
}

function closeAll () {
  if (active) active.close()
  active = null
}

class MpvPlayer {
  // options: { libraryPath, input, start, volume, rate, paused }
  constructor ({ libraryPath, input, start, volume, rate, paused }, callbacks) {
    this.id = nextId++
    this.input = input
    this.callbacks = callbacks
    this.geo = null // { displayWidth, displayHeight }, once known
    this.duration = null
    this.paused = paused
    this.volume = volume
    this.rate = rate
    this.audioId = null
    this.subtitles = null // The selected ones: see setSubtitles
    this.addedSubtitles = new Set()
    this.started = false // The first frame is there
    this.seekWhenStarted = false
    this.ready = false // ...and its size is known
    this.stalled = false
    this.closed = false

    // The clock: `time` seconds, at performance.now() `at`
    this.time = start
    this.at = null // null: not moving
    this.seekId = 0 // The last seek...
    this.seekDone = false // ...and whether mpv is there yet

    this.bounds = null // Last sent, as JSON
    this.raf = null
    ipcRenderer.send('mpvOpen', {
      id: this.id, libraryPath, url: input, start, volume: toMpvVolume(volume), rate, paused
    })
    this.follow()
  }

  // Where the file is, in seconds
  getTime () {
    let time = this.time
    if (this.at !== null && !this.paused && !this.stalled) {
      // (mpv says where it is several times a second)
      time += Math.min(performance.now() - this.at, 1000) / 1000 * this.rate
    }
    return this.duration ? Math.min(time, this.duration) : time
  }

  seek (time) {
    if (this.closed) return
    this.setClock(Math.max(0, time), false)
    this.seekDone = false
    if (!this.started) { // Not loaded yet: see onEvent
      this.seekWhenStarted = true
      return
    }
    ipcRenderer.send('mpvSeek', this.id, this.time, ++this.seekId)
  }

  setPaused (paused) {
    if (this.paused === paused) return
    this.setClock(this.getTime())
    this.paused = paused
    this.set('pause', paused ? 'yes' : 'no')
  }

  setVolume (volume) {
    if (!Number.isFinite(volume) || volume === this.volume) return
    this.volume = volume
    this.set('volume', toMpvVolume(volume))
  }

  setRate (rate) {
    if (!(rate > 0) || rate === this.rate) return
    this.setClock(this.getTime())
    this.rate = rate
    this.set('speed', rate)
  }

  setAudioTrack (id) {
    if (id == null || id === this.audioId) return
    this.audioId = id
    this.set('aid', id)
  }

  // { mpvId } for the file's own, { filePath } for a subtitles file, or null
  setSubtitles (track) {
    if (!this.ready) return // Set again on the next update
    const key = track ? track.filePath : null
    if (key === this.subtitles) return
    this.subtitles = key
    if (!track) {
      this.set('sid', 'no')
    } else if (track.mpvId != null) {
      this.set('sid', track.mpvId)
    } else if (this.addedSubtitles.has(key)) {
      this.command('sub-add', key, 'cached')
    } else {
      this.addedSubtitles.add(key)
      this.command('sub-add', key, 'select')
    }
  }

  close () {
    if (this.closed) return
    this.closed = true
    this.unfollow()
    for (const doc of new Set([document, PipWindow.getDocument()])) setPageMode(doc, null)
    ipcRenderer.send('mpvClose', this.id)
    if (active === this) active = null
  }

  // ---- mpv ----

  command (...args) {
    if (!this.closed) ipcRenderer.send('mpvCommand', this.id, args)
  }

  set (name, value) {
    this.command('set', name, value)
  }

  setClock (time, moving = this.at !== null) {
    this.time = time
    this.at = moving ? performance.now() : null
  }

  onEvent (type, value) {
    if (this.closed) return
    if (type === 'time') {
      // Until it's there, the time is the one from before the seek
      if (this.seekWhenStarted || (this.seekId && !this.seekDone)) return
      this.setClock(value, true)
      this.callbacks.onTimeUpdate()
    } else if (type === 'seeked') {
      if (this.seekId && value === this.seekId) this.seekDone = true
      this.started = true
      this.checkReady()
      if (this.seekWhenStarted) {
        this.seekWhenStarted = false
        this.seek(this.time)
      }
      this.callbacks.onTimeUpdate()
    } else if (type === 'size') {
      this.geo = { displayWidth: value.width, displayHeight: value.height }
      this.checkReady()
    } else if (type === 'duration') {
      this.duration = value
    } else if (type === 'tracks') {
      const audio = value.find((track) => track.type === 'audio' && track.selected)
      if (audio) this.audioId = audio.id
      this.callbacks.onTracks(value)
    } else if (type === 'stalled') {
      this.setClock(this.getTime())
      this.stalled = value
      if (value) this.callbacks.onStalled()
    } else if (type === 'ended') {
      if (this.duration) this.setClock(this.duration, false)
      this.callbacks.onEnded()
    } else if (type === 'error') {
      this.callbacks.onError(value)
    }
  }

  // Playing, and the video's size is known
  checkReady () {
    if (this.ready || !this.started || !this.geo) return
    this.ready = true
    this.callbacks.onReady()
  }

  // ---- The video's place in the page ----

  // Tells the main process each time the element moves. Checked every frame:
  // it moves with the window, the mini player...
  follow () {
    this.unfollow()
    if (this.closed) return
    this.updateBounds()
    // The element's own window: the picture-in-picture window keeps going
    // while the main one is minimized
    const win = (element && element.ownerDocument.defaultView) || window
    this.raf = { win, id: win.requestAnimationFrame(() => this.follow()) }
  }

  unfollow () {
    if (!this.raf) return
    this.raf.win.cancelAnimationFrame(this.raf.id)
    this.raf = null
  }

  updateBounds () {
    // Not ready: the player is black, with its spinner
    let bounds = null
    if (element && element.isConnected && this.ready) {
      const doc = element.ownerDocument
      const rect = element.getBoundingClientRect()
      const scale = doc.defaultView.devicePixelRatio
      const left = Math.round(rect.left * scale)
      const top = Math.round(rect.top * scale)
      bounds = {
        x: left,
        y: top,
        width: Math.round(rect.right * scale) - left,
        height: Math.round(rect.bottom * scale) - top,
        pageHeight: Math.round(doc.defaultView.innerHeight * scale),
        pip: doc !== document
      }
      setPageMode(doc, element.closest('.player.mini') ? rect : 'full')
      if (bounds.pip) setPageMode(document, null)
    } else {
      setPageMode(document, null)
    }
    const json = JSON.stringify(bounds)
    if (json === this.bounds) return
    this.bounds = json
    ipcRenderer.send('mpvBounds', this.id, bounds)
  }
}

// Makes the page see-through where the video is. mode: 'full' (all of it),
// the mini player's DOMRect (a hole in the list under it), or null (opaque)
function setPageMode (doc, mode) {
  const { classList, style } = doc.documentElement
  classList.toggle('mpv-full', mode === 'full')
  classList.toggle('mpv-mini', !!mode && mode !== 'full')
  if (!mode || mode === 'full') return style.removeProperty('--mpv-hole')

  // clip-path is relative to .content, which is below the header
  const content = doc.querySelector('.content').getBoundingClientRect()
  const x = mode.left - content.left
  const y = mode.top - content.top
  const w = mode.width
  const h = mode.height
  const r = 6 // .player.mini's border-radius
  const hole = `path(evenodd, "M0 0H${content.width}V${content.height}H0Z ` +
    `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}` +
    `h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}Z")`
  if (style.getPropertyValue('--mpv-hole') !== hole) style.setProperty('--mpv-hole', hole)
}

// mpv's volume is cubic, to sound even; the player's is like the <video> tag's
function toMpvVolume (volume) {
  return 100 * Math.cbrt(volume)
}
