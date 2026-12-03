// Writes a torrent's tags to its files, so they show up (and are searchable)
// outside the app.
//
// Two places, both of which leave file contents untouched, so torrent hashes
// and seeding are unaffected:
//
//   * Windows "Tags" (System.Keywords), through File Meta
//     (https://github.com/Dijji/FileMeta), which keeps them in an alternate
//     data stream. Only for file types File Meta handles on its own: types
//     with a built-in Windows handler (eg. .mp4, .mkv) would have the tags
//     written into the file itself, so those are skipped. File types with no
//     handler at all (eg. .torrent) get File Meta set up for them, which needs
//     admin rights, so Windows asks first (UAC).
//   * Our own alternate data stream on each downloaded file
//     (<file>:webtorrent.tags), which the app reads back, eg. when a torrent
//     is removed and added again. Not visible in Explorer.

module.exports = {
  isFileMetaInstalled,
  syncTorrent,
  importFromFiles
}

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const config = require('../../config')

const IS_WINDOWS = process.platform === 'win32'
const FILE_META_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'File Metadata')
const FILE_META_ASSOC = path.join(FILE_META_DIR, 'FileMetaAssoc.exe')
const STREAM_NAME = 'webtorrent.tags'
const MAX_FILES = 500 // per torrent: don't spend forever on huge torrents
const FLUSH_DELAY = 1000 // ms: batch up quick changes into one run

// path -> { add: Set, remove: Set }, waiting to be written through File Meta
const pending = new Map()
let flushTimer = null
let running = false
// File types the user declined to set File Meta up for (UAC), this session
const declinedExts = new Set()

function isFileMetaInstalled () {
  return IS_WINDOWS && fs.existsSync(FILE_META_ASSOC)
}

// Adds and removes tags on all of a torrent's files: the .torrent file(s) and
// every downloaded file that exists so far. `allTags` is the torrent's full
// list, for our own stream. `useFileMeta`: the user's preference.
function syncTorrent ({ torrentFiles, downloadedFiles, allTags, add, remove, useFileMeta, onError }) {
  if (!IS_WINDOWS) return
  const files = downloadedFiles.slice(0, MAX_FILES)

  existing(files, (found) => found.forEach((file) => writeStream(file, allTags)))

  if (!useFileMeta || !isFileMetaInstalled()) return
  existing(torrentFiles.concat(files), (found) => {
    found.forEach((file) => queue(file, add, remove))
    scheduleFlush(onError)
  })
}

// Tags saved in a torrent's downloaded files. Calls onDone(tags)
function importFromFiles (downloadedFiles, onDone) {
  if (!IS_WINDOWS || downloadedFiles.length === 0) return onDone([])
  const files = downloadedFiles.slice(0, MAX_FILES)
  const tags = []
  let left = files.length
  files.forEach((file) => {
    fs.readFile(file + ':' + STREAM_NAME, 'utf8', (err, text) => {
      if (!err) {
        try {
          const saved = JSON.parse(text)
          for (const tag of (saved && saved.tags) || []) {
            if (typeof tag === 'string' && !tags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
              tags.push(tag)
            }
          }
        } catch (err) {
          console.warn('Ignoring unreadable tags stream on ' + file, err)
        }
      }
      if (--left === 0) onDone(tags)
    })
  })
}

// Calls onDone with the files that exist, in order
function existing (files, onDone) {
  if (files.length === 0) return onDone([])
  const found = new Array(files.length)
  let left = files.length
  files.forEach((file, i) => {
    fs.stat(file, (err, stat) => {
      if (!err && stat.isFile()) found[i] = file
      if (--left === 0) onDone(found.filter(Boolean))
    })
  })
}

// Our own stream: the full tag list. Removed when there are no tags.
// Only called for files that exist: writing "file:stream" would otherwise
// create an empty file.
function writeStream (file, tags) {
  const done = (err) => {
    if (err && err.code !== 'ENOENT') console.warn('Could not save tags to ' + file, err)
  }
  if (tags.length === 0) fs.unlink(file + ':' + STREAM_NAME, done)
  else fs.writeFile(file + ':' + STREAM_NAME, JSON.stringify({ version: 1, tags }), done)
}

function queue (file, add, remove) {
  let entry = pending.get(file)
  if (!entry) pending.set(file, (entry = { add: new Set(), remove: new Set() }))
  for (const tag of add) {
    entry.remove.delete(tag)
    entry.add.add(tag)
  }
  for (const tag of remove) {
    entry.add.delete(tag)
    entry.remove.add(tag)
  }
}

function scheduleFlush (onError) {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = setTimeout(() => {
    flushTimer = null
    flush(onError)
  }, FLUSH_DELAY)
}

// Writes everything queued, setting File Meta up for new file types first
function flush (onError) {
  if (running) return scheduleFlush(onError) // Try again once this run is done
  if (pending.size === 0) return
  running = true

  const jobs = Array.from(pending, ([file, { add, remove }]) => ({
    path: file, add: Array.from(add), remove: Array.from(remove)
  }))
  pending.clear()
  const exts = Array.from(new Set(jobs.map((j) => path.extname(j.path).toLowerCase())))
    .filter((ext) => /^\.[a-z0-9]{1,16}$/.test(ext))

  runScript({ probe: exts, files: [] }, (err, probed) => {
    if (err) return finish(err)

    // File types with no metadata handler at all: set File Meta up for them
    const toAssociate = exts.filter((ext) => probed.handlers[ext] === 'none' && !declinedExts.has(ext))
    associate(toAssociate, (err) => {
      if (err) {
        console.warn('File Meta was not set up for ' + toAssociate.join(' '), err)
        toAssociate.forEach((ext) => declinedExts.add(ext))
      }
      // Writes are refused (by the script too) unless File Meta handles the type
      runScript({ probe: exts, files: jobs }, (err, result) => {
        if (err) return finish(err)
        const writable = new Set(exts.filter((ext) => result.handlers[ext] === 'filemeta'))
        const failed = result.files.filter((f) =>
          !f.ok && writable.has(path.extname(f.path).toLowerCase()))
        result.files.filter((f) => f.contentChanged).forEach((f) =>
          console.error('Writing tags changed the contents of ' + f.path))
        finish(failed.length > 0
          ? new Error(`Could not write tags to ${failed.length} file(s): ${failed[0].error}`)
          : null)
      })
    })
  })

  function finish (err) {
    running = false
    if (err) {
      console.error(err)
      if (onError) onError(err)
    }
    if (pending.size > 0) scheduleFlush(onError)
  }
}

// Sets File Meta's handler (with its "Simple" profile, which includes Tags)
// up for some file types. Needs admin rights: Windows shows a UAC prompt.
function associate (exts, cb) {
  if (exts.length === 0) return cb(null)
  const quote = (s) => "'" + s.replace(/'/g, "''") + "'"
  const args = ['-a', '-p=simple'].concat(exts).map(quote).join(',')
  const command = `Start-Process -FilePath ${quote(FILE_META_ASSOC)} -ArgumentList ${args} ` +
    '-Verb RunAs -Wait -WindowStyle Hidden'
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 5 * 60 * 1000 }, (err) => cb(err))
}

// Runs static/file-tags.ps1 (copied out of the app bundle, which PowerShell can't read)
function runScript (job, cb) {
  const dir = path.join(os.tmpdir(), 'webtorrent-file-tags')
  const scriptPath = path.join(dir, 'file-tags.ps1')
  const jobPath = path.join(dir, `job-${process.pid}-${Date.now()}.json`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(scriptPath, fs.readFileSync(path.join(config.STATIC_PATH, 'file-tags.ps1')))
    fs.writeFileSync(jobPath, JSON.stringify(job), 'utf8')
  } catch (err) {
    return cb(err)
  }

  execFile('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, jobPath],
    { windowsHide: true, timeout: 2 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 },
    (err, stdout, stderr) => {
      fs.unlink(jobPath, () => {})
      if (err) return cb(new Error((stderr || err.message).trim()))
      try {
        const result = JSON.parse(stdout.trim())
        result.handlers = result.handlers || {}
        // ConvertTo-Json turns a one-element array into an object
        result.files = [].concat(result.files || [])
        cb(null, result)
      } catch (err) {
        cb(new Error('Unexpected output from file-tags.ps1: ' + stdout.slice(0, 200)))
      }
    })
}
