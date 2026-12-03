// Video bookmarks: timestamps within a file of a torrent.
//
// They live in the saved state, as torrentSummary.bookmarks:
//   [{ id, fileIndex, time (seconds), createdAt (ms) }]
//
// On Windows they're also copied into an NTFS alternate data stream on the
// downloaded file itself (<file>:webtorrent.bookmarks), which doesn't change
// the file's contents, so torrent hashes and seeding are unaffected. That way
// they follow the file around (on NTFS drives), and come back if the torrent
// is removed and added again.

module.exports = {
  getBookmarks,
  addBookmark,
  removeBookmark,
  importFromFiles
}

const fs = require('fs')
const path = require('path')

const TorrentPlayer = require('./torrent-player')

const STREAM_NAME = 'webtorrent.bookmarks'
const SAME_TIME = 0.5 // seconds: closer than this counts as the same bookmark
const USE_STREAMS = process.platform === 'win32'

// Bookmarks of a torrent (or one of its files), ordered by file, then time
function getBookmarks (torrentSummary, fileIndex) {
  return (torrentSummary.bookmarks || [])
    .filter((b) => fileIndex === undefined || b.fileIndex === fileIndex)
    .sort((a, b) => (a.fileIndex - b.fileIndex) || (a.time - b.time))
}

// Returns the new bookmark, or null if there's already one at that time
function addBookmark (torrentSummary, fileIndex, time) {
  if (!Number.isFinite(time) || time < 0) return null
  const existing = getBookmarks(torrentSummary, fileIndex)
  if (existing.some((b) => Math.abs(b.time - time) < SAME_TIME)) return null

  const bookmark = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    fileIndex,
    time,
    createdAt: Date.now()
  }
  if (!torrentSummary.bookmarks) torrentSummary.bookmarks = []
  torrentSummary.bookmarks.push(bookmark)
  writeStream(torrentSummary, fileIndex)
  return bookmark
}

function removeBookmark (torrentSummary, id) {
  const list = torrentSummary.bookmarks || []
  const bookmark = list.find((b) => b.id === id)
  if (!bookmark) return false
  torrentSummary.bookmarks = list.filter((b) => b !== bookmark)
  writeStream(torrentSummary, bookmark.fileIndex)
  return true
}

// Reads bookmarks saved in the files' data streams (eg. after the torrent was
// removed and added again) and adds any that are missing.
// Calls onDone(true) if anything was added.
function importFromFiles (torrentSummary, onDone) {
  if (!USE_STREAMS || !torrentSummary.path || !torrentSummary.files) return onDone(false)

  const indexes = []
  torrentSummary.files.forEach((file, i) => {
    if (file && file.path && TorrentPlayer.isPlayable(file)) indexes.push(i)
  })

  let pending = indexes.length
  let added = false
  if (pending === 0) return onDone(false)

  indexes.forEach((fileIndex) => {
    fs.readFile(streamPath(torrentSummary, fileIndex), 'utf8', (err, text) => {
      if (!err) {
        try {
          const saved = JSON.parse(text)
          for (const b of (saved && saved.bookmarks) || []) {
            const existing = getBookmarks(torrentSummary, fileIndex)
            if (!Number.isFinite(b.time) || existing.some((e) => Math.abs(e.time - b.time) < SAME_TIME)) continue
            if (!torrentSummary.bookmarks) torrentSummary.bookmarks = []
            torrentSummary.bookmarks.push({
              id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              fileIndex,
              time: b.time,
              createdAt: Number.isFinite(b.createdAt) ? b.createdAt : Date.now()
            })
            added = true
          }
        } catch (err) {
          console.warn('Ignoring unreadable bookmarks stream', err)
        }
      }
      if (--pending === 0) onDone(added)
    })
  })
}

function filePath (torrentSummary, fileIndex) {
  const file = torrentSummary.files && torrentSummary.files[fileIndex]
  if (!torrentSummary.path || !file || !file.path) return null
  return path.join(torrentSummary.path, file.path)
}

function streamPath (torrentSummary, fileIndex) {
  return filePath(torrentSummary, fileIndex) + ':' + STREAM_NAME
}

// Saves the file's bookmarks into its data stream. Best effort: does nothing
// off Windows, on drives without streams (eg. FAT32), or if the file is missing.
function writeStream (torrentSummary, fileIndex) {
  if (!USE_STREAMS) return
  const file = filePath(torrentSummary, fileIndex)
  if (!file) return

  const bookmarks = getBookmarks(torrentSummary, fileIndex)
    .map((b) => ({ time: b.time, createdAt: b.createdAt }))

  // Writing to "file:stream" would create an empty file if it's missing
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return
    const done = (err) => {
      if (err && err.code !== 'ENOENT') console.warn('Could not save bookmarks to ' + file, err)
    }
    if (bookmarks.length === 0) {
      fs.unlink(file + ':' + STREAM_NAME, done)
    } else {
      fs.writeFile(file + ':' + STREAM_NAME, JSON.stringify({ version: 1, bookmarks }), done)
    }
  })
}
