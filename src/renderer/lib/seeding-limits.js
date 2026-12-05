// When to stop seeding a finished torrent, and speed limits: Preferences >
// Transfers.
//
//   prefs.stopSeeding: 'never' (default), 'whenDone' (right after the
//     download completes), or 'afterUpload' (once it has uploaded
//     prefs.stopSeedingRatio percent of its size, or prefs.stopSeedingSizeGB
//     gigabytes, whichever comes first; either can be left empty)
//   prefs.downloadLimitKB, prefs.uploadLimitKB: KB/s, empty or 0 = unlimited
//
// torrentSummary.uploadedTotal counts everything it uploaded, across runs of
// the app (WebTorrent's own count starts over each time). A torrent the user
// turned back on themselves after it finished (torrentSummary.keepSeeding)
// is left alone.

module.exports = {
  shouldStopSeeding,
  getUploadLimitBytes,
  getSpeedLimits
}

const GB = 1000 * 1000 * 1000 // Like the sizes the app shows (prettier-bytes)

function positive (value) {
  const n = Number(value)
  return value !== null && value !== '' && Number.isFinite(n) && n > 0 ? n : null
}

// Bytes uploaded after which to stop seeding, or null for no limit
function getUploadLimitBytes (prefs, length) {
  if (prefs.stopSeeding !== 'afterUpload') return null
  const limits = []
  const ratio = positive(prefs.stopSeedingRatio)
  const sizeGB = positive(prefs.stopSeedingSizeGB)
  if (ratio && length > 0) limits.push(length * ratio / 100)
  if (sizeGB) limits.push(sizeGB * GB)
  return limits.length ? Math.min(...limits) : null
}

function shouldStopSeeding (state, torrentSummary) {
  const prefs = state.saved.prefs
  if (!prefs.stopSeeding || prefs.stopSeeding === 'never') return false
  if (torrentSummary.status !== 'seeding' || torrentSummary.keepSeeding) return false
  // Not while it's being streamed from (it would stop the video)
  const server = state.server
  if (state.playing.infoHash === torrentSummary.infoHash && !(server && server.fromDisk)) return false

  if (prefs.stopSeeding === 'whenDone') return true
  const length = (torrentSummary.progress && torrentSummary.progress.length) || getLength(torrentSummary)
  const limit = getUploadLimitBytes(prefs, length)
  return limit !== null && (torrentSummary.uploadedTotal || 0) >= limit
}

function getLength (torrentSummary) {
  return (torrentSummary.files || []).reduce((total, file) => total + (file.length || 0), 0)
}

// Bytes per second for WebTorrent's throttleDownload/Upload, -1 = unlimited
function getSpeedLimits (prefs) {
  const rate = (kb) => {
    const n = positive(kb)
    return n ? Math.round(n * 1024) : -1
  }
  return { download: rate(prefs.downloadLimitKB), upload: rate(prefs.uploadLimitKB) }
}
