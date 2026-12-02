module.exports = migrateConfigPath

const fs = require('fs')
const path = require('path')

const config = require('../config')

// On Windows the config (config.json, plus the .torrent files and posters it
// refers to) used to live in %LOCALAPPDATA%\WebTorrent, the same folder the
// Squirrel installer installs the app into. Running WebTorrentSetup.exe again
// deletes that folder, wiping the torrent list and settings. It now lives in
// %APPDATA%\WebTorrent: copy the old one over the first time.
// Runs in the main process before any window opens, so nothing is using it yet.
function migrateConfigPath () {
  const from = config.LEGACY_CONFIG_PATH
  const to = config.CONFIG_PATH
  if (!from || path.resolve(from) === path.resolve(to)) return

  const newConfig = path.join(to, 'config.json')
  const oldConfig = path.join(from, 'config.json')
  if (fs.existsSync(newConfig) || !fs.existsSync(oldConfig)) return

  try {
    fs.mkdirSync(to, { recursive: true })
    for (const dir of ['Torrents', 'Posters']) {
      const src = path.join(from, dir)
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(to, dir), { recursive: true, force: false })
      }
    }
    // Last, so a failed copy above is retried on the next start
    fs.copyFileSync(oldConfig, newConfig)
    console.log(`Moved config from ${from} to ${to}`)
  } catch (err) {
    console.error('Could not move config to ' + to, err)
  }
}
