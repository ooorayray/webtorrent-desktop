// Checks for new versions of the app, from the channel set in update.ini
// (see update-config.js): a GitHub repository's releases, the official
// webtorrent.io server, or any Squirrel update feed.
//
// Windows and macOS install updates with Electron's autoUpdater (Squirrel).
// Otherwise, and for GitHub releases on macOS (which Squirrel.Mac can't read
// directly), the user is told about the new version and given its page.
//
// Checks run at startup, quietly, and from Help > Check for Updates, which
// reports what it found. Either way, once an update has downloaded the user
// is asked to restart into it (after playback, if something is playing), or
// it's installed the next time the app starts.

module.exports = {
  init,
  checkNow
}

const { app, autoUpdater, dialog, ipcMain, shell } = require('electron')
const get = require('simple-get')
const semver = require('semver')

const config = require('../config')
const log = require('./log')
const windows = require('./windows')
const updateConfig = require('./update-config')

let squirrelReady = false
let checking = false
let manual = false // The current check was asked for: report its outcome
let downloaded = null // Version downloaded and waiting for a restart
let pendingVersion = null // Version Squirrel is checking for, if known
let playerOpen = false
let askAfterPlayback = false

function init () {
  // Don't interrupt playback with the "restart to update" question
  ipcMain.on('onPlayerOpen', () => {
    playerOpen = true
  })
  ipcMain.on('onPlayerClose', () => {
    playerOpen = false
    if (askAfterPlayback && downloaded) {
      askAfterPlayback = false
      askToRestart(downloaded)
    }
  })
  check(false)
}

// Help > Check for Updates
function checkNow () {
  check(true)
}

function check (isManual) {
  if (isManual) manual = true
  if (downloaded) return isManual && askToRestart(downloaded)
  if (checking) return

  // Squirrel only works in the installed app
  if (!config.IS_PRODUCTION || config.IS_PORTABLE) {
    if (isManual) {
      report('info', 'Updates only work in the installed app.',
        config.IS_PORTABLE ? 'This is the portable version.' : 'This is a development build.')
    }
    return
  }

  let settings
  try {
    settings = updateConfig.load()
  } catch (err) {
    return fail(`Could not read ${updateConfig.getPath()}: ${err.message}`)
  }

  const { channel } = settings
  log(`Update channel: ${describe(channel)} (${updateConfig.getPath()})`)

  if (channel.type === 'off') {
    if (isManual) reportChannelOff()
    return
  }
  if (channel.type === 'invalid') {
    return fail(`Unknown update channel "${channel.value}" in ${updateConfig.getPath()}`)
  }

  checking = true
  if (channel.type === 'github') return checkGitHub(channel.repo, settings.prerelease)

  const url = channel.type === 'webtorrent'
    ? config.AUTO_UPDATE_URL +
      '?version=' + config.APP_VERSION +
      '&platform=' + process.platform +
      '&sysarch=' + config.OS_SYSARCH
    : channel.url

  if (process.platform === 'linux') checkUpdateServer(url)
  else squirrel(url, null)
}

function describe (channel) {
  if (channel.type === 'github') return 'github:' + channel.repo
  if (channel.type === 'url') return channel.url
  return channel.type
}

// GitHub: find the newest release newer than this version
function checkGitHub (repo, prerelease) {
  const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=30`
  get.concat({
    url: apiUrl,
    json: true,
    headers: { 'user-agent': 'WebTorrent-Desktop', accept: 'application/vnd.github+json' },
    timeout: 30 * 1000
  }, (err, res, releases) => {
    if (err) return fail(err.message)
    if (res.statusCode !== 200 || !Array.isArray(releases)) {
      return fail(`${apiUrl} returned ${res.statusCode}`)
    }

    const release = findNewestRelease(releases, prerelease)
    if (!release) return upToDate()
    log(`Update available: ${release.tag_name}`)

    const assets = (release.assets || []).map((a) => a.name)
    if (process.platform === 'win32' && assets.includes('RELEASES') &&
        assets.some((name) => name.endsWith('.nupkg'))) {
      // Squirrel reads RELEASES from this folder, then downloads the .nupkg
      // it lists from the same place
      const feed = `https://github.com/${repo}/releases/download/${encodeURIComponent(release.tag_name)}`
      return squirrel(feed, release.version)
    }
    if (process.platform === 'win32') {
      log.error(`Update error: Release ${release.tag_name} of ${repo} has no RELEASES and .nupkg files, ` +
        'so it can\'t be installed automatically')
    }
    checking = false
    windows.main.dispatch('updateAvailable', release.version, release.html_url, manual)
    manual = false
  })
}

// Newest published release with a version above ours, or null.
// Tags like "v1.2.3", "1.2.3" or "v1.2.3-beta.1".
function findNewestRelease (releases, prerelease) {
  let newest = null
  for (const release of releases) {
    if (release.draft || (release.prerelease && !prerelease)) continue
    const tag = String(release.tag_name || '').trim()
    const version = semver.valid(tag.replace(/^v/i, '')) || semver.valid(semver.coerce(tag))
    if (!version || !semver.gt(version, config.APP_VERSION)) continue
    if (!newest || semver.gt(version, newest.version)) newest = { ...release, version }
  }
  return newest
}

// Update server (eg. webtorrent.io): 200 + JSON { version } if there's an
// update, 204 if not
function checkUpdateServer (url) {
  get.concat(url, (err, res, data) => {
    if (err) return fail(err.message)
    if (res.statusCode === 204) return upToDate()
    if (res.statusCode !== 200) return fail(`Unexpected status code: ${res.statusCode}`)
    try {
      data = JSON.parse(data)
    } catch (err) {
      return fail(`Invalid JSON response: ${err.message}`)
    }
    checking = false
    windows.main.dispatch('updateAvailable', data.version, null, manual)
    manual = false
  })
}

// Electron's autoUpdater: downloads the update, which is installed the next
// time the app starts (or right away, from the "restart" dialog)
function squirrel (feedUrl, version) {
  if (!squirrelReady) {
    squirrelReady = true
    autoUpdater.on('error', (err) => fail(err.message))
    autoUpdater.on('checking-for-update', () => log('Checking for update'))
    autoUpdater.on('update-available', () => {
      log('Update available, downloading')
      if (manual) {
        report('info', 'An update is available, and is downloading.',
          'WebTorrent will offer to restart once it\'s downloaded. Otherwise it\'s installed the next time ' +
          'WebTorrent starts.')
      }
    })
    autoUpdater.on('update-not-available', () => upToDate())
    autoUpdater.on('update-downloaded', (e, notes, name) => {
      checking = false
      downloaded = pendingVersion || name || 'new'
      log(`Update downloaded: ${downloaded}. It will be installed when WebTorrent restarts.`)
      if (playerOpen && !manual) askAfterPlayback = true
      else askToRestart(downloaded)
    })
  }
  pendingVersion = version
  log(`Checking for update: ${feedUrl}`)
  autoUpdater.setFeedURL({ url: feedUrl })
  autoUpdater.checkForUpdates()
}

function upToDate () {
  checking = false
  log('No update available')
  if (manual) {
    manual = false
    report('info', 'WebTorrent is up to date.', `Version ${config.APP_VERSION} is the newest version.`)
  }
}

function fail (message) {
  checking = false
  log.error(`Update error: ${message}`)
  if (manual) {
    manual = false
    report('error', 'Could not check for updates.', message)
  }
}

function askToRestart (version) {
  manual = false
  dialog.showMessageBox(getDialogParent(), {
    type: 'info',
    title: 'Update ready',
    message: `WebTorrent ${version} is ready to install.`,
    detail: 'Restart now to install it, or it will be installed the next time WebTorrent starts.',
    buttons: ['Restart Now', 'Later'],
    defaultId: 0,
    cancelId: 1
  }).then(({ response }) => {
    if (response === 0) restartAndInstall()
  })
}

// Saves the app's state, then lets Squirrel restart into the new version
function restartAndInstall () {
  app.isQuitting = true // Closing the window really quits, and the usual quit doesn't run again
  let done = false
  const install = () => {
    if (done) return
    done = true
    autoUpdater.quitAndInstall()
  }
  ipcMain.once('stateSaved', install)
  windows.main.dispatch('stateSaveImmediate')
  setTimeout(install, 4000)
}

function reportChannelOff () {
  dialog.showMessageBox(getDialogParent(), {
    type: 'info',
    title: 'Check for Updates',
    message: 'Update checks are turned off.',
    detail: `To turn them on, set "channel" in ${updateConfig.getPath()}.`,
    buttons: ['OK', 'Open Settings File'],
    defaultId: 0,
    cancelId: 0
  }).then(({ response }) => {
    if (response === 1) shell.openPath(updateConfig.getPath())
  })
}

function report (type, message, detail) {
  dialog.showMessageBox(getDialogParent(), {
    type,
    title: 'Check for Updates',
    message,
    detail,
    buttons: ['OK']
  })
}

// The main window, unless it's hidden (eg. in the tray): then the dialog
// shows on its own
function getDialogParent () {
  const win = windows.main.win
  return win && !win.isDestroyed() && win.isVisible() ? win : undefined
}
