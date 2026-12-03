// Where to get app updates from, set in update.ini in the config folder
// (eg. %APPDATA%\WebTorrent\update.ini). Written with the defaults and some
// help text the first time the app checks for updates.

module.exports = {
  load,
  parseChannel,
  getPath
}

const fs = require('fs')
const path = require('path')

const config = require('../config')

const FILE_NAME = 'update.ini'

const TEMPLATE = `; WebTorrent update settings. Changes apply the next time WebTorrent starts.

[update]

; Where to look for new versions:
;
;   github:OWNER/REPO   The newest release of a GitHub repository.
;                       On Windows, the release needs the RELEASES and .nupkg
;                       files from the build attached, and installs itself.
;                       On macOS and Linux, you're told about new versions.
;   webtorrent          Official WebTorrent releases (webtorrent.io).
;   https://...         A Squirrel update feed: a folder holding RELEASES and
;                       .nupkg files (Windows), or an update server.
;   off                 Never check for updates.
;
channel = ${config.UPDATE_CHANNEL}

; Also update to pre-releases (GitHub only): true or false
prerelease = false
`

function getPath () {
  return path.join(config.CONFIG_PATH, FILE_NAME)
}

// Returns { channel: {...parseChannel}, prerelease }
function load () {
  const filePath = getPath()
  let text = null
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, TEMPLATE)
    } catch (err) {
      // Not fatal: use the defaults
    }
  }

  const values = text ? parseIni(text) : {}
  return {
    channel: parseChannel(values.channel || config.UPDATE_CHANNEL),
    prerelease: /^(true|yes|1|on)$/i.test(values.prerelease || '')
  }
}

// Minimal INI: "key = value" lines, ; or # comments, [sections] ignored.
// Keys are case-insensitive.
function parseIni (text) {
  const values = {}
  for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    line = line.trim()
    if (!line || line[0] === ';' || line[0] === '#' || line[0] === '[') continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    let value = line.slice(eq + 1).trim()
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    values[line.slice(0, eq).trim().toLowerCase()] = value
  }
  return values
}

// "github:owner/repo", "webtorrent", "https://...", "off"
function parseChannel (value) {
  value = String(value).trim()
  let match
  if (/^(off|none|false|disabled?)$/i.test(value)) return { type: 'off' }
  if (/^webtorrent$/i.test(value)) return { type: 'webtorrent' }
  if ((match = /^github:\s*([\w.-]+)\/([\w.-]+)$/i.exec(value))) {
    return { type: 'github', repo: match[1] + '/' + match[2] }
  }
  // A GitHub repo URL works too
  if ((match = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?:releases\/?)?$/i.exec(value))) {
    return { type: 'github', repo: match[1] + '/' + match[2] }
  }
  if (/^https?:\/\//i.test(value)) return { type: 'url', url: value.replace(/\/+$/, '') }
  return { type: 'invalid', value }
}
