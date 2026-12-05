const fs = require('fs')
const path = require('path')
const { ipcRenderer } = require('electron')
const Clipboard = require('../lib/clipboard')
const SeedingLimits = require('../lib/seeding-limits')
const remote = require('@electron/remote')

const { dispatch } = require('../lib/dispatcher')
const { TorrentKeyNotFoundError } = require('../lib/errors')
const sound = require('../lib/sound')
const TorrentSummary = require('../lib/torrent-summary')
const Bookmarks = require('../lib/bookmarks')
const Tags = require('../lib/tags')
const FileTags = require('../lib/file-tags')

const instantIoRegex = /^(https:\/\/)?instant\.io\/#/

// Controls the torrent list: creating, adding, deleting, & manipulating torrents
module.exports = class TorrentListController {
  constructor (state) {
    this.state = state

    // Torrent list view prefs were added after the config format was set, so
    // fill in defaults for existing configs
    const prefs = state.saved.prefs
    if (!prefs.torrentListView) prefs.torrentListView = 'default'
    if (!prefs.torrentListSortBy) prefs.torrentListSortBy = 'dateAdded'
    if (prefs.torrentListSortDesc === undefined) prefs.torrentListSortDesc = true
    if (prefs.showFavoritesOnly === undefined) prefs.showFavoritesOnly = false
  }

  // Adds a torrent to the list, starts downloading/seeding.
  // TorrentID can be a magnet URI, infohash, or torrent file: https://git.io/vik9M
  addTorrent (torrentId) {
    if (torrentId.path) {
      // Use path string instead of W3C File object
      torrentId = torrentId.path
    }

    // Trim extra spaces off pasted magnet links
    if (typeof torrentId === 'string') {
      torrentId = torrentId.trim()
    }

    // Allow a instant.io link to be pasted
    if (typeof torrentId === 'string' && instantIoRegex.test(torrentId)) {
      torrentId = torrentId.slice(torrentId.indexOf('#') + 1)
    }

    const torrentKey = this.state.nextTorrentKey++
    const downloadPath = this.state.saved.prefs.downloadPath

    // Remember where a .torrent file was opened from, to tag it too
    if (typeof torrentId === 'string' && /\.torrent$/i.test(torrentId) && path.isAbsolute(torrentId)) {
      if (!this.state.torrentSources) this.state.torrentSources = {}
      this.state.torrentSources[torrentKey] = torrentId
    }

    ipcRenderer.send('wt-start-torrenting', torrentKey, torrentId, downloadPath)

    if (this.state.location.url() === 'player') {
      // Don't interrupt the video: add it silently, just close eg. the
      // "Open Torrent Address" dialog if that's how it was added
      this.state.modal = null
    } else {
      dispatch('backToList')
    }
  }

  // Shows the Create Torrent page with options to seed a given file or folder
  showCreateTorrent (files) {
    // You can only create torrents from the home screen.
    if (this.state.location.url() !== 'home') {
      return dispatch('error', 'Please go back to the torrent list before creating a new torrent.')
    }

    // Files will either be an array of file objects, which we can send directly
    // to the create-torrent screen
    if (files.length === 0 || typeof files[0] !== 'string') {
      this.state.location.go({
        url: 'create-torrent',
        files,
        setup: (cb) => {
          this.state.window.title = 'Create New Torrent'
          cb(null)
        }
      })
      return
    }

    // ... or it will be an array of mixed file and folder paths. We have to walk
    // through all the folders and find the files
    findFilesRecursive(files, (allFiles) => this.showCreateTorrent(allFiles))
  }

  // Creates a new torrent and start seeeding
  createTorrent (options) {
    const state = this.state
    const torrentKey = state.nextTorrentKey++
    ipcRenderer.send('wt-create-torrent', torrentKey, options)
    state.location.cancel()
  }

  // Starts downloading and/or seeding a given torrentSummary.
  startTorrentingSummary (torrentKey) {
    const s = TorrentSummary.getByKey(this.state, torrentKey)
    if (!s) throw new TorrentKeyNotFoundError(torrentKey)

    // New torrent: give it a path
    if (!s.path) {
      // Use Downloads folder by default
      s.path = this.state.saved.prefs.downloadPath
      return start()
    }

    const fileOrFolder = TorrentSummary.getFileOrFolder(s)

    // New torrent: metadata not yet received
    if (!fileOrFolder) return start()

    // Existing torrent: check that the path is still there.
    //
    // Only refuse to start when the download *folder* itself is gone (eg. an
    // external drive is unplugged), since starting then would fail or write
    // to the wrong place. If the folder exists but the torrent's own file or
    // subfolder doesn't, WebTorrent simply (re)creates it, exactly like
    // removing and re-adding the .torrent would. That case used to be flagged
    // as "path missing" too, eg. for torrents that were paused before any data
    // was written to disk, or whose data was moved/deleted.
    fs.stat(fileOrFolder, err => {
      if (!err) return start()
      fs.stat(s.path, (err, stat) => {
        if (!err && stat.isDirectory()) return start()
        console.error('Path missing for torrent %s: %s', s.infoHash, s.path)
        s.error = 'path-missing'
        // If we were trying to stream this torrent, stop. Don't interrupt
        // playback of some other torrent though.
        const state = this.state
        if (state.playing.infoHash === s.infoHash) {
          dispatch('stopPlayback')
        } else if (state.location.url() !== 'player') {
          dispatch('backToList')
        }
      })
    })

    function start () {
      if (s.error === 'path-missing') delete s.error
      ipcRenderer.send('wt-start-torrenting',
        s.torrentKey,
        TorrentSummary.getTorrentId(s),
        s.path,
        s.fileModtimes,
        s.selections)
    }
  }

  setGlobalTrackers (globalTrackers) {
    ipcRenderer.send('wt-set-global-trackers', globalTrackers)
  }

  // Preferences > Transfers: download and upload speed limits
  applySpeedLimits () {
    ipcRenderer.send('wt-set-speed-limits', SeedingLimits.getSpeedLimits(this.state.saved.prefs))
  }

  // Preferences > Transfers: stops seeding the torrents that reached the limit
  enforceSeedingLimits () {
    this.state.saved.torrents
      .filter((torrentSummary) => SeedingLimits.shouldStopSeeding(this.state, torrentSummary))
      .forEach((torrentSummary) => this.stopSeeding(torrentSummary.infoHash))
  }

  // A finished torrent reached its seeding limit: stop it (it shows as "Not
  // seeding", and can be turned back on)
  stopSeeding (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (!torrentSummary || torrentSummary.status !== 'seeding') return
    console.log('Seeding limit reached, stopping: %s', torrentSummary.name)
    this.pauseTorrent(torrentSummary, false)
    dispatch('stateSave')
  }

  // TODO: use torrentKey, not infoHash
  toggleTorrent (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)

    // A torrent stuck on "path missing" was never actually started, so
    // toggling it should try again rather than pause it
    if (torrentSummary.error === 'path-missing') {
      return this.retryTorrent(infoHash)
    }

    if (torrentSummary.status === 'paused') {
      // Turned back on after it finished: the user wants it seeding, so the
      // seeding limits (Preferences > Transfers) leave it alone
      if (torrentSummary.done) torrentSummary.keepSeeding = true
      torrentSummary.status = 'new'
      this.startTorrentingSummary(torrentSummary.torrentKey)
      sound.play('ENABLE')
      return
    }

    delete torrentSummary.keepSeeding
    this.pauseTorrent(torrentSummary, true)
  }

  // Clears an error (eg. "path missing") and tries to start the torrent again
  retryTorrent (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (!torrentSummary) throw new TorrentKeyNotFoundError(infoHash)
    delete torrentSummary.error
    ipcRenderer.send('wt-stop-torrenting', torrentSummary.infoHash)
    torrentSummary.status = 'new'
    this.startTorrentingSummary(torrentSummary.torrentKey)
    sound.play('ENABLE')
  }

  toggleFavorite (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (!torrentSummary) throw new TorrentKeyNotFoundError(infoHash)
    torrentSummary.favorite = !torrentSummary.favorite
    dispatch('stateSave')
  }

  toggleCompactList () {
    const prefs = this.state.saved.prefs
    prefs.torrentListView = prefs.torrentListView === 'compact' ? 'default' : 'compact'
    this.onTorrentListViewChanged()
  }

  toggleShowFavoritesOnly () {
    const prefs = this.state.saved.prefs
    prefs.showFavoritesOnly = !prefs.showFavoritesOnly
    this.onTorrentListViewChanged()
  }

  // Click a column header: sort by it, or flip the direction if already sorted by it
  setTorrentListSort (sortBy) {
    const prefs = this.state.saved.prefs
    // While searching, results are ordered by relevance until a column is clicked
    const search = this.state.search
    if (search.query.trim() && !search.sortByColumn) {
      search.sortByColumn = true
      if (prefs.torrentListSortBy === sortBy) return
    }

    if (prefs.torrentListSortBy === sortBy) {
      prefs.torrentListSortDesc = !prefs.torrentListSortDesc
    } else {
      prefs.torrentListSortBy = sortBy
      // Newest first for dates, A-Z for names, active first for status
      prefs.torrentListSortDesc = sortBy === 'dateAdded'
    }
    dispatch('stateSaveImmediate')
  }

  // Syncs the View menu checkboxes, and saves the pref unless told not to.
  // Saves immediately (like the Preferences page) rather than debounced, so
  // the view survives even if the app is killed right after toggling.
  onTorrentListViewChanged (save = true) {
    const prefs = this.state.saved.prefs
    ipcRenderer.send('onTorrentListViewChanged', {
      compact: prefs.torrentListView === 'compact',
      favoritesOnly: !!prefs.showFavoritesOnly
    })
    if (save) dispatch('stateSaveImmediate')
  }

  // Torrents added before "date added" was tracked: use the time the .torrent
  // file was saved to the app's config folder as a best guess
  backfillDateAdded () {
    const missing = this.state.saved.torrents.filter((s) => !s.dateAdded && s.torrentFileName)
    let remaining = missing.length
    missing.forEach((s) => {
      fs.stat(TorrentSummary.getTorrentPath(s), (err, stat) => {
        if (!err) s.dateAdded = Math.round(stat.birthtimeMs || stat.mtimeMs)
        if (--remaining === 0) dispatch('stateSave')
      })
    })
  }

  pauseAllTorrents () {
    this.state.saved.torrents.forEach((torrentSummary) => {
      if (torrentSummary.status === 'downloading' ||
          torrentSummary.status === 'seeding') {
        torrentSummary.status = 'paused'
        delete torrentSummary.keepSeeding
        ipcRenderer.send('wt-stop-torrenting', torrentSummary.infoHash)
      }
    })
    sound.play('DISABLE')
  }

  resumeAllTorrents () {
    this.state.saved.torrents.forEach((torrentSummary) => {
      if (torrentSummary.status === 'paused') {
        if (torrentSummary.done) torrentSummary.keepSeeding = true // See toggleTorrent
        torrentSummary.status = 'downloading'
        this.startTorrentingSummary(torrentSummary.torrentKey)
      }
    })
    sound.play('ENABLE')
  }

  pauseTorrent (torrentSummary, playSound) {
    torrentSummary.status = 'paused'
    ipcRenderer.send('wt-stop-torrenting', torrentSummary.infoHash)

    if (playSound) sound.play('DISABLE')
  }

  prioritizeTorrent (infoHash) {
    this.state.saved.torrents
      .filter(torrent => ['downloading', 'seeding'].includes(torrent.status)) // Active torrents only.
      .forEach((torrent) => { // Pause all active torrents except the one that started playing.
        if (infoHash === torrent.infoHash) return

        // Pause torrent without playing sounds.
        this.pauseTorrent(torrent, false)

        this.state.saved.torrentsToResume.push(torrent.infoHash)
      })

    console.log('Playback Priority: paused torrents: ', this.state.saved.torrentsToResume)
  }

  resumePausedTorrents () {
    console.log('Playback Priority: resuming paused torrents')
    if (!this.state.saved.torrentsToResume || !this.state.saved.torrentsToResume.length) return
    this.state.saved.torrentsToResume.forEach((infoHash) => {
      // Started again as they were, not like a click on their toggle (which
      // would also exempt them from the seeding limits: see toggleTorrent)
      const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
      if (!torrentSummary || torrentSummary.status !== 'paused') return
      torrentSummary.status = 'new'
      this.startTorrentingSummary(torrentSummary.torrentKey)
    })

    // reset paused torrents
    this.state.saved.torrentsToResume = []
  }

  toggleTorrentFile (infoHash, index) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    torrentSummary.selections[index] = !torrentSummary.selections[index]

    // Let the WebTorrent process know to start or stop fetching that file
    if (torrentSummary.status !== 'paused') {
      ipcRenderer.send('wt-select-files', infoHash, torrentSummary.selections)
    }
  }

  playBookmark (infoHash, id) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    const bookmark = torrentSummary && (torrentSummary.bookmarks || []).find((b) => b.id === id)
    if (!bookmark) return
    dispatch('playFile', infoHash, bookmark.fileIndex, bookmark.time)
  }

  removeBookmark (infoHash, id) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (torrentSummary && Bookmarks.removeBookmark(torrentSummary, id)) {
      dispatch('stateSave')
    }
  }

  // Brings back bookmarks and tags saved in the downloaded files themselves
  importFromFiles (torrentSummary) {
    const changed = () => {
      dispatch('stateSave')
      dispatch('update')
    }
    Bookmarks.importFromFiles(torrentSummary, (added) => {
      if (added) changed()
    })
    FileTags.importFromFiles(getDownloadedFilePaths(torrentSummary), (tags) => {
      const missing = tags.filter((tag) => !Tags.hasTag(torrentSummary.tags, tag))
      if (missing.length === 0) return
      torrentSummary.tags = (torrentSummary.tags || []).concat(missing)
      changed()
    })
  }

  importAllFromFiles () {
    this.state.saved.torrents.forEach((ts) => this.importFromFiles(ts))
  }

  // Tags: applied to the torrent in the app, and to its .torrent file and
  // downloaded files (see file-tags.js)
  addTag (infoHash, tag) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    tag = Tags.cleanTag(tag)
    if (!torrentSummary || !tag) return
    Tags.recordTagUse(this.state, tag)
    if (!Tags.hasTag(torrentSummary.tags, tag)) {
      torrentSummary.tags = (torrentSummary.tags || []).concat([tag])
      this.syncFileTags(torrentSummary, [tag], [])
    }
    dispatch('stateSave')
  }

  // Renames a tag on every torrent that has it, and on their files.
  // Renaming onto an existing tag merges the two.
  renameTag (oldTag, newTag) {
    newTag = Tags.cleanTag(newTag)
    if (!oldTag || !newTag || newTag === oldTag) return
    const oldLower = oldTag.toLowerCase()
    const newLower = newTag.toLowerCase()
    for (const ts of this.state.saved.torrents) {
      if (!Tags.hasTag(ts.tags, oldTag)) continue
      const renamed = []
      for (const tag of ts.tags) {
        const t = tag.toLowerCase() === oldLower ? newTag : tag
        if (!Tags.hasTag(renamed, t)) renamed.push(t)
      }
      ts.tags = renamed
      // Only the case changed: adding the new spelling replaces the old one
      this.syncFileTags(ts, [newTag], oldLower === newLower ? [] : [oldTag])
    }
    Tags.renameInHistory(this.state, oldTag, newTag)
    if (this.state.search.query.trim().toLowerCase() === oldLower) {
      dispatch('setSearchQuery', newTag)
    }
    dispatch('stateSave')
  }

  // Removes a tag from every torrent, and their files, and forgets it
  deleteTagEverywhere (tag) {
    for (const ts of this.state.saved.torrents) {
      if (!Tags.hasTag(ts.tags, tag)) continue
      ts.tags = ts.tags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
      this.syncFileTags(ts, [], [tag])
    }
    Tags.forget(this.state, tag)
    dispatch('stateSave')
  }

  // Removes a tag from the recent tags and suggestions, until it's used again
  dismissRecentTag (tag) {
    Tags.dismissRecentTag(this.state, tag)
    dispatch('stateSave')
  }

  removeTag (infoHash, tag) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (!torrentSummary || !Tags.hasTag(torrentSummary.tags, tag)) return
    const lower = tag.toLowerCase()
    torrentSummary.tags = torrentSummary.tags.filter((t) => t.toLowerCase() !== lower)
    this.syncFileTags(torrentSummary, [], [tag])
    dispatch('stateSave')
  }

  // Files finished downloading since the tags were added: tag them too
  syncAllFileTags (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (!torrentSummary || !torrentSummary.tags || torrentSummary.tags.length === 0) return
    this.syncFileTags(torrentSummary, torrentSummary.tags, [])
  }

  syncFileTags (torrentSummary, add, remove) {
    FileTags.syncTorrent({
      torrentFiles: [TorrentSummary.getTorrentPath(torrentSummary), torrentSummary.sourceTorrentPath]
        .filter(Boolean),
      downloadedFiles: getDownloadedFilePaths(torrentSummary),
      allTags: torrentSummary.tags || [],
      add,
      remove,
      useFileMeta: this.state.saved.prefs.writeFileTags !== false,
      onError: (err) => dispatch('error', err.message)
    })
  }

  openTagPicker (infoHash) {
    this.state.tagPicker = { infoHash }
  }

  closeTagPicker () {
    this.state.tagPicker = null
  }

  confirmDeleteTorrent (infoHash, deleteData) {
    // "Do not ask this again" (also in Preferences). Deleting data always asks.
    if (!deleteData && this.state.saved.prefs.confirmRemoveTorrent === false) {
      return this.deleteTorrent(infoHash, false)
    }
    this.state.modal = {
      id: 'remove-torrent-modal',
      infoHash,
      deleteData
    }
  }

  confirmDeleteAllTorrents (deleteData) {
    this.state.modal = {
      id: 'delete-all-torrents-modal',
      deleteData
    }
  }

  // TODO: use torrentKey, not infoHash
  deleteTorrent (infoHash, deleteData) {
    const index = this.state.saved.torrents.findIndex((x) => x.infoHash === infoHash)

    if (index > -1) {
      const summary = this.state.saved.torrents[index]

      // Stop the mini player if it's playing this torrent
      if (this.state.playing.infoHash === infoHash) dispatch('stopPlayback')

      deleteTorrentFile(summary, deleteData)

      // remove torrent from saved list
      this.state.saved.torrents.splice(index, 1)
      dispatch('stateSave')

      // prevent user from going forward to a deleted torrent
      this.state.location.clearForward('player')
      sound.play('DELETE')
    } else {
      throw new TorrentKeyNotFoundError(infoHash)
    }
  }

  deleteAllTorrents (deleteData) {
    // Stop playback (player screen or mini player) before its torrent is deleted
    if (this.state.playing.infoHash) dispatch('stopPlayback')

    this.state.saved.torrents.forEach((summary) => deleteTorrentFile(summary, deleteData))

    this.state.saved.torrents = []
    dispatch('stateSave')

    // prevent user from going forward to a deleted torrent
    this.state.location.clearForward('player')
    sound.play('DELETE')
  }

  toggleSelectTorrent (infoHash) {
    if (this.state.selectedInfoHash === infoHash) {
      this.state.selectedInfoHash = null
    } else {
      this.state.selectedInfoHash = infoHash
    }
  }

  openTorrentContextMenu (infoHash) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    const menu = new remote.Menu()

    menu.append(new remote.MenuItem({
      label: torrentSummary.favorite ? 'Remove from Favorites' : 'Add to Favorites',
      click: () => dispatch('toggleFavorite', torrentSummary.infoHash)
    }))

    menu.append(new remote.MenuItem({
      label: 'Add Tags...',
      click: () => dispatch('openTagPicker', torrentSummary.infoHash)
    }))

    if (torrentSummary.error) {
      menu.append(new remote.MenuItem({
        label: 'Retry',
        click: () => dispatch('retryTorrent', torrentSummary.infoHash)
      }))
    }

    menu.append(new remote.MenuItem({
      type: 'separator'
    }))

    menu.append(new remote.MenuItem({
      label: 'Remove From List',
      click: () => dispatch('confirmDeleteTorrent', torrentSummary.infoHash, false)
    }))

    menu.append(new remote.MenuItem({
      label: 'Remove Data File',
      click: () => dispatch('confirmDeleteTorrent', torrentSummary.infoHash, true)
    }))

    menu.append(new remote.MenuItem({
      type: 'separator'
    }))

    if (torrentSummary.files) {
      menu.append(new remote.MenuItem({
        label: process.platform === 'darwin' ? 'Show in Finder' : 'Show in Folder',
        click: () => showItemInFolder(torrentSummary)
      }))
      menu.append(new remote.MenuItem({
        type: 'separator'
      }))
    }

    menu.append(new remote.MenuItem({
      label: 'Copy Magnet Link to Clipboard',
      click: () => Clipboard.writeText(torrentSummary.magnetURI)
    }))

    menu.append(new remote.MenuItem({
      label: 'Copy Instant.io Link to Clipboard',
      click: () => Clipboard.writeText(`https://instant.io/#${torrentSummary.infoHash}`)
    }))

    menu.append(new remote.MenuItem({
      label: 'Save Torrent File As...',
      click: () => dispatch('saveTorrentFileAs', torrentSummary.torrentKey),
      enabled: torrentSummary.torrentFileName != null
    }))

    menu.append(new remote.MenuItem({
      type: 'separator'
    }))

    const sortedByName = this.state.saved.prefs.sortByName
    menu.append(new remote.MenuItem({
      label: `${sortedByName ? '✓ ' : ''}Sort by Name`,
      click: () => dispatch('updatePreferences', 'sortByName', !sortedByName)
    }))

    menu.popup({ window: remote.getCurrentWindow() })
  }

  // Takes a torrentSummary or torrentKey
  // Shows a Save File dialog, then saves the .torrent file wherever the user requests
  saveTorrentFileAs (torrentKey) {
    const torrentSummary = TorrentSummary.getByKey(this.state, torrentKey)
    if (!torrentSummary) throw new TorrentKeyNotFoundError(torrentKey)
    const downloadPath = this.state.saved.prefs.downloadPath
    const newFileName = path.parse(torrentSummary.name).name + '.torrent'
    const win = remote.getCurrentWindow()
    const opts = {
      title: 'Save Torrent File',
      defaultPath: path.join(downloadPath, newFileName),
      filters: [
        { name: 'Torrent Files', extensions: ['torrent'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      buttonLabel: 'Save'
    }

    const savePath = remote.dialog.showSaveDialogSync(win, opts)

    if (!savePath) return // They clicked Cancel
    console.log('Saving torrent ' + torrentKey + ' to ' + savePath)
    const torrentPath = TorrentSummary.getTorrentPath(torrentSummary)
    fs.readFile(torrentPath, (err, torrentFile) => {
      if (err) return dispatch('error', err)
      fs.writeFile(savePath, torrentFile, err => {
        if (err) return dispatch('error', err)
      })
    })
  }
}

// Recursively finds {name, path, size} for all files in a folder
// Calls `cb` on success, calls `onError` on failure
function findFilesRecursive (paths, cb_) {
  if (paths.length > 1) {
    let numComplete = 0
    const ret = []
    paths.forEach(path => {
      findFilesRecursive([path], fileObjs => {
        ret.push(...fileObjs)
        if (++numComplete === paths.length) {
          ret.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path))
          cb_(ret)
        }
      })
    })
    return
  }

  const fileOrFolder = paths[0]
  fs.stat(fileOrFolder, (err, stat) => {
    if (err) return dispatch('error', err)

    // Files: return name, path, and size
    if (!stat.isDirectory()) {
      const filePath = fileOrFolder
      return cb_([{
        name: path.basename(filePath),
        path: filePath,
        size: stat.size
      }])
    }

    // Folders: recurse, make a list of all the files
    const folderPath = fileOrFolder
    fs.readdir(folderPath, (err, fileNames) => {
      if (err) return dispatch('error', err)
      const paths = fileNames.map((fileName) => path.join(folderPath, fileName))
      findFilesRecursive(paths, cb_)
    })
  })
}

function deleteFile (path) {
  if (!path) return
  fs.unlink(path, err => {
    if (err) dispatch('error', err)
  })
}

// Delete all files in a torrent
function moveItemToTrash (torrentSummary) {
  const filePath = TorrentSummary.getFileOrFolder(torrentSummary)
  if (filePath) ipcRenderer.send('moveItemToTrash', filePath)
}

function showItemInFolder (torrentSummary) {
  ipcRenderer.send('showItemInFolder', TorrentSummary.getFileOrFolder(torrentSummary))
}

// Absolute paths of all the torrent's files (downloaded or not)
function getDownloadedFilePaths (torrentSummary) {
  if (!torrentSummary.path || !torrentSummary.files) return []
  return torrentSummary.files
    .filter((file) => file && file.path)
    .map((file) => path.join(torrentSummary.path, file.path))
}

function deleteTorrentFile (torrentSummary, deleteData) {
  ipcRenderer.send('wt-stop-torrenting', torrentSummary.infoHash)

  // remove torrent and poster file
  deleteFile(TorrentSummary.getTorrentPath(torrentSummary))
  deleteFile(TorrentSummary.getPosterPath(torrentSummary))

  // optionally delete the torrent data
  if (deleteData) moveItemToTrash(torrentSummary)
}
