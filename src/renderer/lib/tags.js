// Torrent tags: helpers shared by the torrent list and its controller.
//
// torrentSummary.tags: ['tag', ...], in the order they were added
// state.saved.tagHistory: { 'lowercase tag': { tag, lastUsed (ms), dismissed } }
//   dismissed: removed from the recent tags (and suggestions) until used again

module.exports = {
  cleanTag,
  hasTag,
  getKnownTags,
  getRecentTags,
  recordTagUse,
  dismissRecentTag,
  renameInHistory,
  forget,
  countTorrents
}

const MAX_LENGTH = 64

// Trims and collapses whitespace. Returns '' for an empty tag.
function cleanTag (tag) {
  return String(tag || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LENGTH)
}

function hasTag (tags, tag) {
  const lower = tag.toLowerCase()
  return (tags || []).some((t) => t.toLowerCase() === lower)
}

// Every tag used so far: on any torrent, or in the history. Alphabetical.
function getKnownTags (state) {
  const byLower = new Map()
  for (const { tag } of Object.values(state.saved.tagHistory || {})) {
    byLower.set(tag.toLowerCase(), tag)
  }
  for (const ts of state.saved.torrents) {
    for (const tag of ts.tags || []) {
      if (!byLower.has(tag.toLowerCase())) byLower.set(tag.toLowerCase(), tag)
    }
  }
  return Array.from(byLower.values())
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
}

// The most recently applied tags, newest first
function getRecentTags (state, count) {
  return Object.values(state.saved.tagHistory || {})
    .filter((entry) => !entry.dismissed)
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, Math.max(0, count))
    .map((entry) => entry.tag)
}

function recordTagUse (state, tag) {
  if (!state.saved.tagHistory) state.saved.tagHistory = {}
  state.saved.tagHistory[tag.toLowerCase()] = { tag, lastUsed: Date.now() }
}

// Moves a tag's history entry to its new name, merging with the new name's own
function renameInHistory (state, oldTag, newTag) {
  const history = state.saved.tagHistory || (state.saved.tagHistory = {})
  const oldEntry = history[oldTag.toLowerCase()]
  const newEntry = history[newTag.toLowerCase()]
  delete history[oldTag.toLowerCase()]
  const latest = [oldEntry, newEntry].filter(Boolean)
    .sort((a, b) => b.lastUsed - a.lastUsed)[0]
  if (latest) {
    history[newTag.toLowerCase()] = { tag: newTag, lastUsed: latest.lastUsed, dismissed: !!latest.dismissed }
  }
}

// Removes a tag from the history (no longer known, unless a torrent has it)
function forget (state, tag) {
  if (state.saved.tagHistory) delete state.saved.tagHistory[tag.toLowerCase()]
}

function countTorrents (state, tag) {
  return state.saved.torrents.filter((ts) => hasTag(ts.tags, tag)).length
}

// Removes a tag from the recent tags. It stays a known tag.
function dismissRecentTag (state, tag) {
  const entry = (state.saved.tagHistory || {})[tag.toLowerCase()]
  if (entry) entry.dismissed = true
}
