// Plays video with libmpv, under the main window's page (Preferences >
// Playback, experimental, Windows 11). The renderer's side, which drives
// this, is renderer/lib/mpv-player.js.
//
//   * mpv draws in a child window of ours (the container), kept below
//     Chromium's, and the page is see-through where the video is: the player's
//     controls are the usual HTML, over the video. For that, the window has to
//     be created see-through: see getWindowOptions.
//   * The container follows the player: full size, the mini player's corner,
//     or the picture-in-picture window. mpv doesn't notice: it just fills it.
//   * libmpv-2.dll is called directly, through koffi. All calls are
//     asynchronous: waiting for mpv here could deadlock, as its window belongs
//     to one of ours.

module.exports = {
  init,
  isSupported,
  getWindowOptions,
  onPipClosing,
  quit
}

const { app, ipcMain } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')

const config = require('../config')
const log = require('./log')

const DLL = 'libmpv-2.dll'
const DEFAULT_PATH = path.join(config.CONFIG_PATH, 'mpv', DLL)
const MIN_WINDOWS_BUILD = 22621 // Windows 11 22H2: window backdrops

// Set before mpv starts
const OPTIONS = {
  config: 'no',
  'load-scripts': 'no',
  ytdl: 'no',
  terminal: 'no',
  osc: 'no',
  'osd-level': 0,
  'input-default-bindings': 'no',
  'input-vo-keyboard': 'no',
  'input-cursor': 'no',
  'input-media-keys': 'no',
  'media-controls': 'no',
  'cursor-autohide': 'no',
  'stop-screensaver': 'no', // See power-save-blocker.js
  'audio-client-name': config.APP_NAME,
  idle: 'yes',
  'keep-open': 'yes', // At the end, keep the last frame: see 'eof-reached'
  'keep-open-pause': 'no',
  vo: 'gpu-next',
  'gpu-api': 'd3d11',
  hwdec: 'auto-safe',
  'hr-seek': 'yes',
  sid: 'no',
  'network-timeout': 0 // Torrent data can take any time to come
}
const OBSERVED = ['time-pos', 'duration', 'eof-reached', 'paused-for-cache']

// mpv_event_id and mpv_format, from mpv/client.h
const EVENT_SHUTDOWN = 1
const EVENT_LOG_MESSAGE = 2
const EVENT_COMMAND_REPLY = 5
const EVENT_END_FILE = 7
const EVENT_FILE_LOADED = 8
const EVENT_VIDEO_RECONFIG = 17
const EVENT_PLAYBACK_RESTART = 21
const EVENT_PROPERTY_CHANGE = 22
const END_FILE_ERROR = 4
const FORMAT_STRING = 1

let windowIsReady = false // The main window was created see-through
let mpv = null // The Mpv instance: created once, then reused for each file
let container = 0 // The window mpv draws in (HWND)
let containerParent = 0
let keepBelow = null // Timer
let playerId = null // The renderer's player that's using mpv
let lastTimeSent = 0

function isSupported () {
  return process.platform === 'win32' && process.arch === 'x64' &&
    Number(os.release().split('.')[2]) >= MIN_WINDOWS_BUILD
}

// The BrowserWindow options for a window the video can show through.
// The page still looks opaque: it has its own background, except where the
// video is (see main.css).
function getWindowOptions (prefs) {
  if (!prefs.mpv || !isSupported()) return {}
  windowIsReady = true
  return { backgroundMaterial: 'mica', backgroundColor: '#00000000' }
}

function findLibrary (prefPath) {
  return [prefPath, DEFAULT_PATH].find((file) => file && fs.existsSync(file)) || null
}

function init () {
  // { supported, ready: the window was created for it, path: libmpv or null }
  ipcMain.on('mpvStatus', (e, prefPath) => {
    e.returnValue = {
      supported: isSupported(),
      ready: windowIsReady,
      path: findLibrary(prefPath),
      defaultPath: DEFAULT_PATH
    }
  })
  ipcMain.on('mpvOpen', (e, options) => {
    try {
      open(options)
    } catch (err) {
      log('mpv: ' + err.stack)
      send(options.id, 'error', err.message)
    }
  })
  ipcMain.on('mpvCommand', (e, id, args) => {
    if (id === playerId && mpv) mpv.command(args)
  })
  ipcMain.on('mpvSeek', (e, id, time, seekId) => {
    if (id !== playerId || !mpv) return
    mpv.command(['seek', time, 'absolute+exact'], (err) => {
      if (id !== playerId) return
      if (err) send(id, 'seeked', seekId) // eg. not loaded yet: don't wait for it
      else mpv.seekId = seekId
    })
  })
  ipcMain.on('mpvBounds', (e, id, bounds) => {
    if (id === playerId) setBounds(bounds)
  })
  ipcMain.on('mpvClose', (e, id) => {
    if (id === playerId) close()
  })

  // Let mpv finish before the process goes away
  app.on('will-quit', (e) => {
    if (!mpv) return
    e.preventDefault()
    quit(() => app.quit())
  })
}

function send (id, type, value) {
  require('./windows').main.send('mpvEvent', id, type, value)
}

function open ({ id, libraryPath, url, start, volume, rate, paused }) {
  const file = findLibrary(libraryPath)
  if (!windowIsReady) throw new Error('Restart WebTorrent to play with mpv')
  if (!file) throw new Error(DLL + ' was not found')

  const win = require('./windows').main.win
  if (!container) {
    containerParent = win32().getHandle(win)
    container = win32().createContainer(containerParent)
  }
  if (!mpv) mpv = new Mpv(file, container)

  playerId = id
  lastTimeSent = 0
  mpv.seekId = null
  mpv.isLoaded = false
  // (Their defaults, or the last file's, otherwise)
  mpv.set('start', start > 0 ? start : 'none')
  mpv.set('pause', paused ? 'yes' : 'no')
  mpv.set('volume', volume)
  mpv.set('speed', rate)
  mpv.set('aid', 'auto')
  mpv.set('sid', 'no')
  mpv.command(['loadfile', url, 'replace'], (err) => {
    if (err && id === playerId) send(id, 'error', err.message)
  })
}

function close () {
  playerId = null
  if (mpv) mpv.command(['stop'])
  setBounds(null)
}

// Where the video goes: { x, y, width, height } in pixels, in the page, which
// is `pageHeight` high. `pip`: in the picture-in-picture window. null hides it.
function setBounds (bounds) {
  if (!container) return
  clearInterval(keepBelow)
  if (!bounds) return win32().hide(container)

  const { main } = require('./windows')
  const win = bounds.pip ? main.pipWin : main.win
  if (!win || win.isDestroyed()) return
  const parent = win32().getHandle(win)
  if (parent !== containerParent) {
    win32().setParent(container, parent)
    containerParent = parent
  }
  // The menu bar is in the window too, above the page
  const menuHeight = Math.max(0, win32().getClientHeight(parent) - bounds.pageHeight)
  win32().showBelow(container, { ...bounds, y: bounds.y + menuHeight })
  // Chromium may create its own drawing window later (in a new window), or
  // again: stay below it
  keepBelow = setInterval(() => {
    if (!win.isDestroyed()) win32().lower(container)
  }, 250)
}

// Windows destroys a window's children with it: save ours first
function onPipClosing () {
  const { main } = require('./windows')
  if (!container || !main.win || main.win.isDestroyed()) return
  const parent = win32().getHandle(main.win)
  if (parent === containerParent) return
  clearInterval(keepBelow)
  win32().hide(container)
  win32().setParent(container, parent)
  containerParent = parent
}

function quit (cb) {
  clearInterval(keepBelow)
  playerId = null
  if (!mpv) return cb()
  const instance = mpv
  let done = false
  const finish = () => {
    if (done) return
    done = true
    mpv = null
    cb()
  }
  instance.onClosed = finish
  instance.command(['quit'])
  setTimeout(finish, 2000)
}

function onEvent (type, value) {
  const id = playerId
  if (type === 'log') return log('mpv: ' + value)
  if (type === 'closed') {
    mpv = null
    if (id != null) send(id, 'error', 'mpv stopped')
    return
  }
  if (id == null) return

  if (type === 'time') {
    // About every frame: the renderer fills in between
    if (Date.now() - lastTimeSent < 200) return
    lastTimeSent = Date.now()
  }
  send(id, type, value)
}

// ---- libmpv ----

class Mpv {
  constructor (libraryPath, wid) {
    this.api = loadLibrary(libraryPath)
    this.callbacks = new Map() // Command id -> callback
    this.nextId = 1
    this.seekId = null // The renderer's last seek
    this.isLoaded = false
    this.onClosed = null

    const { api } = this
    this.handle = api.create()
    if (!this.handle) throw new Error('Could not create an mpv player')
    const options = Object.assign({ wid }, OPTIONS)
    for (const name in options) {
      const code = api.setOption(this.handle, name, String(options[name]))
      // An option another version of mpv doesn't have isn't worth failing for
      if (code < 0) log(`mpv: option ${name}: ${api.errorString(code)}`)
    }
    api.requestLog(this.handle, 'warn')
    const code = api.initialize(this.handle)
    if (code < 0) {
      api.destroy.async(this.handle, () => {})
      throw new Error('Could not start mpv: ' + api.errorString(code))
    }
    for (const name of OBSERVED) api.observe(this.handle, 0, name, FORMAT_STRING)
    this.waitEvent()
  }

  command (args, cb) {
    if (!this.handle) return
    const id = this.nextId++
    const code = this.api.command(this.handle, id, args.map(String).concat(null))
    const what = args[0] + ' ' + args[1]
    const done = (err) => {
      if (err) log(`mpv: ${what}: ${err.message}`)
      if (cb) cb(err)
    }
    if (code < 0) return done(new Error(this.api.errorString(code)))
    this.callbacks.set(id, done)
  }

  set (name, value) {
    this.command(['set', name, value])
  }

  // Asynchronous: mpv's core may be busy
  get (name, cb) {
    if (!this.handle) return
    this.api.getString.async(this.handle, name, (err, pointer) => {
      if (err || !pointer) return cb(null)
      const value = this.api.decodeString(pointer)
      this.api.free(pointer)
      cb(value)
    })
  }

  // Waits on another thread
  waitEvent () {
    this.api.waitEvent.async(this.handle, 0.5, (err, pointer) => {
      const event = err ? { id: EVENT_SHUTDOWN } : this.api.decodeEvent(pointer)
      if (event.id === EVENT_SHUTDOWN) {
        const handle = this.handle
        this.handle = null
        return this.api.destroy.async(handle, () => {
          if (this.onClosed) this.onClosed()
          else onEvent('closed')
        })
      }
      try {
        this.handleEvent(event)
      } catch (err) {
        log('mpv: ' + err.stack)
      }
      this.waitEvent()
    })
  }

  handleEvent (event) {
    const { api } = this
    if (event.id === EVENT_COMMAND_REPLY) {
      const id = Number(event.userdata)
      const done = this.callbacks.get(id)
      this.callbacks.delete(id)
      if (done) done(event.error < 0 ? new Error(api.errorString(event.error)) : null)
    } else if (event.id === EVENT_PROPERTY_CHANGE) {
      const { name, value } = api.decodeProperty(event.data)
      if (!this.isLoaded) return // Of the previous file
      if (name === 'time-pos' && value !== null) onEvent('time', Number(value))
      else if (name === 'duration' && value !== null) onEvent('duration', Number(value))
      else if (name === 'eof-reached' && value === 'yes') onEvent('ended')
      else if (name === 'paused-for-cache') onEvent('stalled', value === 'yes')
    } else if (event.id === EVENT_FILE_LOADED) {
      this.isLoaded = true
      this.get('track-list', (json) => onEvent('tracks', parseTracks(json)))
      this.get('duration', (value) => value && onEvent('duration', Number(value)))
    } else if (event.id === EVENT_VIDEO_RECONFIG) {
      // The size to show it at: rotated, and with non-square pixels stretched
      this.get('video-out-params/dw', (width) => {
        this.get('video-out-params/dh', (height) => {
          if (width > 0 && height > 0) onEvent('size', { width: Number(width), height: Number(height) })
        })
      })
    } else if (event.id === EVENT_PLAYBACK_RESTART) {
      onEvent('seeked', this.seekId) // Or started playing
    } else if (event.id === EVENT_END_FILE) {
      const { reason, error } = api.decodeEndFile(event.data)
      if (reason === END_FILE_ERROR) onEvent('error', api.errorString(error))
    } else if (event.id === EVENT_LOG_MESSAGE) {
      onEvent('log', api.decodeLog(event.data))
    }
  }
}

// [{ id, type: 'video' | 'audio' | 'sub', lang, title, codec, selected }]
function parseTracks (json) {
  try {
    return JSON.parse(json).filter((track) => !track.external && !track.albumart)
      .map(({ id, type, lang, title, codec, selected }) => ({ id, type, lang, title, codec, selected }))
  } catch (err) {
    return []
  }
}

let api = null
function loadLibrary (libraryPath) {
  if (api) return api
  const koffi = require('koffi')
  const lib = koffi.load(libraryPath)

  koffi.opaque('mpv_handle')
  const Event = koffi.struct('mpv_event', { id: 'int', error: 'int', userdata: 'uint64_t', data: 'void *' })
  const Property = koffi.struct('mpv_event_property', { name: 'const char *', format: 'int', data: 'void *' })
  const LogMessage = koffi.struct('mpv_event_log_message', { prefix: 'const char *', level: 'const char *', text: 'const char *', logLevel: 'int' })
  const EndFile = koffi.struct('mpv_event_end_file', { reason: 'int', error: 'int' })

  api = {
    create: lib.func('mpv_handle *mpv_create()'),
    initialize: lib.func('int mpv_initialize(mpv_handle *)'),
    destroy: lib.func('void mpv_terminate_destroy(mpv_handle *)'),
    setOption: lib.func('int mpv_set_option_string(mpv_handle *, const char *, const char *)'),
    command: lib.func('int mpv_command_async(mpv_handle *, uint64_t, const char **)'),
    observe: lib.func('int mpv_observe_property(mpv_handle *, uint64_t, const char *, int)'),
    getString: lib.func('void *mpv_get_property_string(mpv_handle *, const char *)'),
    free: lib.func('void mpv_free(void *)'),
    requestLog: lib.func('int mpv_request_log_messages(mpv_handle *, const char *)'),
    waitEvent: lib.func('mpv_event *mpv_wait_event(mpv_handle *, double)'),
    errorString: lib.func('const char *mpv_error_string(int)'),

    decodeString: (pointer) => koffi.decode(pointer, 'char', -1),
    decodeEvent: (pointer) => koffi.decode(pointer, Event),
    decodeEndFile: (pointer) => koffi.decode(pointer, EndFile),
    decodeLog: (pointer) => {
      const { prefix, level, text } = koffi.decode(pointer, LogMessage)
      return `[${prefix}] ${level}: ${text.trim()}`
    },
    decodeProperty: (pointer) => {
      const { name, format, data } = koffi.decode(pointer, Property)
      return { name, value: format === FORMAT_STRING ? koffi.decode(data, 'char *') : null }
    }
  }
  return api
}

// ---- Windows ----

let win32Api = null
function win32 () {
  if (win32Api) return win32Api
  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  const GetClientRect = user32.func('bool __stdcall GetClientRect(intptr_t, _Out_ RECT *)')
  const CreateWindowExW = user32.func('intptr_t __stdcall CreateWindowExW(uint32_t, str16, str16, uint32_t, int, int, int, int, intptr_t, intptr_t, intptr_t, intptr_t)')
  const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t, intptr_t, int, int, int, int, uint32_t)')
  const SetParent = user32.func('intptr_t __stdcall SetParent(intptr_t, intptr_t)')
  const ShowWindow = user32.func('bool __stdcall ShowWindow(intptr_t, int)')
  const EnableWindow = user32.func('bool __stdcall EnableWindow(intptr_t, bool)')

  const WS_CHILD = 0x40000000
  const WS_CLIPSIBLINGS = 0x04000000
  const WS_CLIPCHILDREN = 0x02000000
  const HWND_BOTTOM = 1
  const SW_HIDE = 0
  const SWP_NOSIZE = 0x1
  const SWP_NOMOVE = 0x2
  const SWP_NOACTIVATE = 0x10
  const SWP_SHOWWINDOW = 0x40

  win32Api = {
    getHandle: (win) => Number(win.getNativeWindowHandle().readBigUInt64LE()),
    getClientHeight: (handle) => {
      const rect = {}
      GetClientRect(handle, rect)
      return rect.bottom
    },
    // Disabled, so that the mouse goes to the page over it, mpv's own window
    // (in the container) included: Windows sends the mouse messages over a
    // disabled child window to its parent. (Otherwise mpv's window, on mpv's
    // own thread, would take them, and the page would never see the mouse move
    // over the video.)
    createContainer: (parent) => {
      const handle = Number(CreateWindowExW(0, 'Static', '', WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
        0, 0, 16, 16, parent, 0, 0, 0))
      if (!handle) throw new Error('Could not create a window for the video')
      EnableWindow(handle, false)
      return handle
    },
    setParent: (handle, parent) => SetParent(handle, parent),
    hide: (handle) => ShowWindow(handle, SW_HIDE),
    lower: (handle) => SetWindowPos(handle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE),
    showBelow: (handle, { x, y, width, height }) =>
      SetWindowPos(handle, HWND_BOTTOM, x, y, width, height, SWP_NOACTIVATE | SWP_SHOWWINDOW)
  }
  return win32Api
}
