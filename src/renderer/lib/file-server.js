// Serves a torrent's downloaded files straight from disk, for playback.
//
// Playing a file that's already fully downloaded doesn't need the torrent
// to be running (which would also seed it): this server stands in for
// WebTorrent's streaming server, with the same URLs (/<file index>/<name>,
// with byte ranges for seeking) and the same server info, so the player,
// FFmpeg, external players and casting all work unchanged.

module.exports = {
  isComplete,
  start,
  stop,
  isServing
}

const fs = require('fs')
const http = require('http')
const path = require('path')
const networkAddress = require('network-address')

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.vtt': 'text/vtt',
  '.srt': 'text/plain'
}

let server = null
let serving = null // infoHash of the torrent being served

function filePath (torrentSummary, index) {
  const file = torrentSummary.files && torrentSummary.files[index]
  if (!torrentSummary.path || !file || !file.path) return null
  return path.join(torrentSummary.path, file.path)
}

// Is this file of the torrent fully on disk? (Its full size: a partly
// downloaded file is allocated as it downloads, so it's smaller until done.)
function isComplete (torrentSummary, index) {
  const file = torrentSummary.files && torrentSummary.files[index]
  const p = filePath(torrentSummary, index)
  if (!file || !p) return false
  try {
    const stat = fs.statSync(p)
    return stat.isFile() && (file.length == null || stat.size === file.length) &&
      !(torrentSummary.progress && torrentSummary.progress.files &&
        torrentSummary.progress.files[index] &&
        torrentSummary.progress.files[index].numPiecesPresent < torrentSummary.progress.files[index].numPieces)
  } catch (err) {
    return false
  }
}

function isServing (infoHash) {
  return !!server && (!infoHash || serving === infoHash)
}

// Calls onReady(serverInfo), like WebTorrent's 'wt-server-running'
function start (torrentSummary, onReady) {
  stop()
  serving = torrentSummary.infoHash
  const thisServer = server = http.createServer((req, res) => handle(torrentSummary, req, res))
  server.on('error', (err) => console.error('File server error', err))
  server.listen(0, () => {
    if (server !== thisServer) return // Stopped meanwhile
    const port = server.address().port
    const address = networkAddress()
    onReady({
      torrentKey: torrentSummary.torrentKey,
      localURL: 'http://localhost:' + port,
      networkURL: 'http://' + address + ':' + port,
      networkAddress: address,
      fromDisk: true // Not WebTorrent's: the torrent isn't running
    })
  })
}

function stop () {
  if (server) server.close()
  server = null
  serving = null
}

function handle (torrentSummary, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405
    return res.end()
  }
  const match = /^\/(\d+)(\/|$)/.exec(decodeURIComponent(req.url.split('?')[0]))
  const index = match ? Number(match[1]) : -1
  const p = index >= 0 && isComplete(torrentSummary, index) && filePath(torrentSummary, index)
  if (!p) {
    res.statusCode = 404
    return res.end()
  }

  fs.stat(p, (err, stat) => {
    if (err) {
      res.statusCode = 404
      return res.end()
    }
    const size = stat.size
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', MIME_TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream')
    res.setHeader('Access-Control-Allow-Origin', '*') // Like WebTorrent's server (casting devices)

    let start = 0
    let end = size - 1
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
    if (range && size > 0) {
      if (range[1] === '') { // Last N bytes
        start = Math.max(0, size - Number(range[2]))
      } else {
        start = Number(range[1])
        if (range[2] !== '') end = Math.min(Number(range[2]), size - 1)
      }
      if (start > end || start >= size) {
        res.statusCode = 416
        res.setHeader('Content-Range', `bytes */${size}`)
        return res.end()
      }
      res.statusCode = 206
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    res.setHeader('Content-Length', size === 0 ? 0 : end - start + 1)
    if (req.method === 'HEAD' || size === 0) return res.end()

    const stream = fs.createReadStream(p, { start, end })
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  })
}
