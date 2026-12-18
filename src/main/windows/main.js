const main = module.exports = {
  dispatch,
  hide,
  init,
  send,
  setAspectRatio,
  setBounds,
  setPipAspectRatio,
  pipDragStart,
  pipDragMove,
  setProgress,
  setTitle,
  show,
  toggleAlwaysOnTop,
  toggleDevTools,
  toggleFullScreen,
  win: null,
  pipWin: null
}

const { app, BrowserWindow, screen } = require('electron')
const debounce = require('debounce')

const config = require('../../config')
const log = require('../log')
const menu = require('../menu')
const mpv = require('../mpv')

function init (state, options) {
  if (main.win) {
    return main.win.show()
  }

  const initialBounds = Object.assign(config.WINDOW_INITIAL_BOUNDS, state.saved.bounds)

  const win = main.win = new BrowserWindow({
    backgroundColor: '#282828',
    darkTheme: true, // Forces dark theme (GTK+3)
    height: initialBounds.height,
    icon: getIconPath(), // Window icon (Windows, Linux)
    minHeight: config.WINDOW_MIN_HEIGHT,
    minWidth: config.WINDOW_MIN_WIDTH,
    show: false,
    title: config.APP_WINDOW_TITLE,
    titleBarStyle: 'hiddenInset', // Hide title bar (Mac)
    useContentSize: true, // Specify web page size without OS chrome
    width: initialBounds.width,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      enableBlinkFeatures: 'AudioVideoTracks',
      backgroundThrottling: false
    },
    x: initialBounds.x,
    y: initialBounds.y,
    ...mpv.getWindowOptions(state.saved.prefs)
  })
  require('@electron/remote/main').enable(win.webContents)

  win.loadURL(config.WINDOW_MAIN)

  win.once('ready-to-show', () => {
    if (!options.hidden) win.show()
  })

  if (win.setSheetOffset) {
    win.setSheetOffset(config.UI_HEADER_HEIGHT)
  }

  win.webContents.on('dom-ready', () => {
    menu.onToggleFullScreen(main.win.isFullScreen())
  })

  // The custom picture-in-picture window (see renderer/lib/pip-window.js):
  // frameless and always on top. Other windows open as before.
  win.webContents.setWindowOpenHandler(({ frameName }) => {
    if (frameName !== 'webtorrent-pip') return { action: 'allow' }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        frame: false,
        alwaysOnTop: true,
        // In the taskbar (with the app's other windows) and Alt+Tab
        skipTaskbar: false,
        icon: getIconPath(),
        resizable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        minWidth: 200,
        minHeight: 112,
        backgroundColor: '#000000',
        title: config.APP_WINDOW_TITLE,
        webPreferences: {
          // Share the main window's (unsandboxed) process, so the player can
          // be rendered into this window. Since Electron 45 a sandboxed child
          // gets its own process, and window.open() would return null.
          sandbox: false,
          backgroundThrottling: false
        },
        ...mpv.getWindowOptions(state.saved.prefs)
      }
    }
  })
  win.webContents.on('did-create-window', (child, { frameName }) => {
    if (frameName !== 'webtorrent-pip') return
    main.pipWin = child
    // The highest level, above other always-on-top windows
    child.setAlwaysOnTop(true, 'screen-saver')
    // Another window that's also always on top (eg. a game in borderless
    // full screen) goes above it when it's activated: raise it back, without
    // taking focus. The PiP window usually isn't the one losing focus (the
    // user clicks from the main window into the game), so this checks every
    // second. (A game in exclusive full screen owns the display: nothing
    // shows over it.)
    const keepOnTop = setInterval(() => {
      if (child.isDestroyed() || !child.isVisible() || child.isFocused()) return
      child.moveTop()
    }, 1000)
    child.on('close', () => mpv.onPipClosing())
    child.on('closed', () => {
      clearInterval(keepOnTop)
      if (main.pipWin === child) main.pipWin = null
    })
  })

  win.webContents.on('will-navigate', (e) => {
    // Prevent drag-and-drop from navigating the Electron window, which can happen
    // before our drag-and-drop handlers have been initialized.
    e.preventDefault()
  })

  win.on('blur', onWindowBlur)
  win.on('focus', onWindowFocus)

  win.on('hide', onWindowBlur)
  win.on('show', onWindowFocus)

  win.on('enter-full-screen', () => {
    menu.onToggleFullScreen(true)
    send('fullscreenChanged', true)
    win.setMenuBarVisibility(false)
  })

  win.on('leave-full-screen', () => {
    menu.onToggleFullScreen(false)
    send('fullscreenChanged', false)
    win.setMenuBarVisibility(true)
  })

  win.on('move', debounce(e => {
    send('windowBoundsChanged', main.win.getBounds())
  }, 1000))

  win.on('resize', debounce(e => {
    send('windowBoundsChanged', main.win.getBounds())
  }, 1000))

  win.on('close', e => {
    if (process.platform !== 'darwin') {
      const tray = require('../tray')
      if (!tray.hasTray()) {
        app.quit()
        return
      }
    }
    if (!app.isQuitting) {
      e.preventDefault()
      hide()
    }
  })
}

function dispatch (...args) {
  send('dispatch', ...args)
}

function hide () {
  if (!main.win) return
  dispatch('windowHidden')
  main.win.hide()
}

function send (...args) {
  if (!main.win) return
  main.win.send(...args)
}

/**
 * Enforce window aspect ratio. Remove with 0. (Mac)
 */
function setAspectRatio (aspectRatio) {
  if (!main.win) return
  main.win.setAspectRatio(aspectRatio)
}

/**
 * Change the size of the window.
 * TODO: Clean this up? Seems overly complicated.
 */
function setBounds (bounds, maximize) {
  // Do nothing in fullscreen
  if (!main.win || main.win.isFullScreen()) {
    log('setBounds: not setting bounds because already in full screen mode')
    return
  }

  // Maximize or minimize, if the second argument is present
  if (maximize === true && !main.win.isMaximized()) {
    log('setBounds: maximizing')
    main.win.maximize()
  } else if (maximize === false && main.win.isMaximized()) {
    log('setBounds: minimizing')
    main.win.unmaximize()
  }

  const willBeMaximized = typeof maximize === 'boolean' ? maximize : main.win.isMaximized()
  // Assuming we're not maximized or maximizing, set the window size
  if (!willBeMaximized) {
    log(`setBounds: setting bounds to ${JSON.stringify(bounds)}`)
    const area = screen.getDisplayMatching(main.win.getBounds()).workArea

    // Never make the window bigger than the screen (minus the taskbar/dock),
    // or the title bar can end up off screen. For content bounds, leave room
    // for the window frame too. Shrinking keeps the shape (the video's).
    const winBounds = main.win.getBounds()
    const contentBounds = main.win.getContentBounds()
    const frameWidth = bounds.contentBounds ? winBounds.width - contentBounds.width : 0
    const frameHeight = bounds.contentBounds ? winBounds.height - contentBounds.height : 0
    const scale = Math.min(1,
      (area.width - frameWidth) / bounds.width,
      (area.height - frameHeight) / bounds.height)
    if (scale < 1) {
      bounds.width = Math.floor(bounds.width * scale)
      bounds.height = Math.floor(bounds.height * scale)
      log(`setBounds: shrunk to fit screen: ${bounds.width}x${bounds.height}`)
    }

    const outerWidth = bounds.width + frameWidth
    const outerHeight = bounds.height + frameHeight
    if (bounds.x === null && bounds.y === null) {
      // X and Y not specified? By default, center on current screen
      bounds.x = Math.round(area.x + (area.width / 2) - (outerWidth / 2))
      bounds.y = Math.round(area.y + (area.height / 2) - (outerHeight / 2))
      log(`setBounds: centered to ${JSON.stringify(bounds)}`)
    }
    // Keep the title bar on screen
    bounds.x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - outerWidth))
    bounds.y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - outerHeight))
    if (bounds.contentBounds) {
      // setContentBounds positions the content area, not the frame
      bounds.x += Math.round(frameWidth / 2)
      bounds.y += frameHeight - Math.round(frameWidth / 2)
    }
    // Resize the window's content area (so window border doesn't need to be taken
    // into account)
    if (bounds.contentBounds) {
      main.win.setContentBounds(bounds, true)
    } else {
      main.win.setBounds(bounds, true)
    }
  } else {
    log('setBounds: not setting bounds because of window maximization')
  }
}

/**
 * Set progress bar to [0, 1]. Indeterminate when > 1. Remove with < 0.
 */
function setProgress (progress) {
  if (!main.win) return
  main.win.setProgressBar(progress)
}

function setTitle (title) {
  if (!main.win) return
  main.win.setTitle(title)
}

function show () {
  if (!main.win) return
  main.win.show()
}

// Sets whether the window should always show on top of other windows
function toggleAlwaysOnTop (flag) {
  if (!main.win) return
  if (flag == null) {
    flag = !main.win.isAlwaysOnTop()
  }
  log(`toggleAlwaysOnTop ${flag}`)
  main.win.setAlwaysOnTop(flag)
  menu.onToggleAlwaysOnTop(flag)
}

function toggleDevTools () {
  if (!main.win) return
  log('toggleDevTools')
  if (main.win.webContents.isDevToolsOpened()) {
    main.win.webContents.closeDevTools()
  } else {
    main.win.webContents.openDevTools({ mode: 'detach' })
  }
}

function toggleFullScreen (flag) {
  if (!main.win || !main.win.isVisible()) {
    return
  }

  if (flag == null) flag = !main.win.isFullScreen()

  log(`toggleFullScreen ${flag}`)

  if (flag) {
    // Fullscreen and aspect ratio do not play well together. (Mac)
    main.win.setAspectRatio(0)
  }

  main.win.setFullScreen(flag)
}

function onWindowBlur () {
  menu.setWindowFocus(false)

  if (process.platform !== 'darwin') {
    const tray = require('../tray')
    tray.setWindowFocus(false)
  }
}

function onWindowFocus () {
  menu.setWindowFocus(true)

  if (process.platform !== 'darwin') {
    const tray = require('../tray')
    tray.setWindowFocus(true)
  }
}

function getIconPath () {
  return process.platform === 'win32'
    ? config.APP_ICON + '.ico'
    : config.APP_ICON + '.png'
}

// Keeps the picture-in-picture window the video's shape while resizing
function setPipAspectRatio (aspectRatio) {
  if (main.pipWin && !main.pipWin.isDestroyed()) main.pipWin.setAspectRatio(aspectRatio)
}

// Dragging the picture-in-picture window (see renderer/lib/pip-window.js):
// moves it by how far the mouse went since the drag started. Only the
// position changes, never the size.
let pipDragOrigin = null
function pipDragStart () {
  if (main.pipWin && !main.pipWin.isDestroyed()) pipDragOrigin = main.pipWin.getPosition()
}

function pipDragMove (dx, dy) {
  if (!pipDragOrigin || !main.pipWin || main.pipWin.isDestroyed()) return
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
  main.pipWin.setPosition(Math.round(pipDragOrigin[0] + dx), Math.round(pipDragOrigin[1] + dy))
}
