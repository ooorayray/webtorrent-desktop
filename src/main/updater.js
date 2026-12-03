// Checks for new versions of the app, from the channel set in update.ini
// (see update-config.js): a GitHub repository's releases, the official
// webtorrent.io server, or any Squirrel update feed.
//
// Windows and macOS install updates with Electron's autoUpdater (Squirrel).
// Otherwise, and for GitHub releases on macOS (which Squirrel.Mac can't read
// directly), the user is told about the new version and given its page.

module.exports = {
  init
}

const { autoUpdater } = require('electron')
const get = require('simple-get')
const semver = require('semver')

const config = require('../config')
const log = require('./log')
const windows = require('./windows')
const updateConfig = require('./update-config')

function init () {
  // Squirrel only works in the installed app
  if (!config.IS_PRODUCTION || config.IS_PORTABLE) return

  let settings
  try {
    settings = updateConfig.load()
  } catch (err) {
    return log.error(`Update error: Could not read ${updateConfig.getPath()}: ${err.message}`)
  }

  const { channel } = settings
  log(`Update channel: ${describe(channel)} (${updateConfig.getPath()})`)

  if (channel.type === 'off') return
  if (channel.type === 'invalid') {
    return log.error(`Update error: Unknown update channel "${channel.value}" in ${updateConfig.getPath()}`)
  }
  if (channel.type === 'github') return checkGitHub(channel.repo, settings.prerelease)

  const url = channel.type === 'webtorrent'
    ? config.AUTO_UPDATE_URL +
      '?version=' + config.APP_VERSION +
      '&platform=' + process.platform +
      '&sysarch=' + config.OS_SYSARCH
    : channel.url

  if (process.platform === 'linux') checkUpdateServer(url)
  else squirrel(url)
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
    if (err) return log(`Update error: ${err.message}`)
    if (res.statusCode !== 200 || !Array.isArray(releases)) {
      return log(`Update error: ${apiUrl} returned ${res.statusCode}`)
    }

    const release = findNewestRelease(releases, prerelease)
    if (!release) return log('No update available')
    log(`Update available: ${release.tag_name}`)

    const assets = (release.assets || []).map((a) => a.name)
    if (process.platform === 'win32' && assets.includes('RELEASES') &&
        assets.some((name) => name.endsWith('.nupkg'))) {
      // Squirrel reads RELEASES from this folder, then downloads the .nupkg
      // it lists from the same place
      return squirrel(`https://github.com/${repo}/releases/download/${encodeURIComponent(release.tag_name)}`)
    }
    if (process.platform === 'win32') {
      log.error(`Update error: Release ${release.tag_name} of ${repo} has no RELEASES and .nupkg files, ` +
        'so it can\'t be installed automatically')
    }
    windows.main.dispatch('updateAvailable', release.version, release.html_url)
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
    if (err) return log(`Update error: ${err.message}`)
    if (res.statusCode === 204) return log('No update available')
    if (res.statusCode !== 200) return log(`Update error: Unexpected status code: ${res.statusCode}`)
    try {
      data = JSON.parse(data)
    } catch (err) {
      return log(`Update error: Invalid JSON response: ${err.message}`)
    }
    windows.main.dispatch('updateAvailable', data.version)
  })
}

// Electron's autoUpdater: downloads the update, which is installed the next
// time the app starts
function squirrel (feedUrl) {
  autoUpdater.on('error', (err) => log.error(`Update error: ${err.message}`))
  autoUpdater.on('checking-for-update', () => log(`Checking for update: ${feedUrl}`))
  autoUpdater.on('update-available', () => log('Update available, downloading'))
  autoUpdater.on('update-not-available', () => log('No update available'))
  autoUpdater.on('update-downloaded', (e, notes, name) =>
    log(`Update downloaded: ${name || ''}. It will be installed when WebTorrent restarts.`))

  autoUpdater.setFeedURL({ url: feedUrl })
  autoUpdater.checkForUpdates()
}
