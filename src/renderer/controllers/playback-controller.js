const { ipcRenderer } = require('electron')
const path = require('path')

const Cast = require('../lib/cast')
const { dispatch } = require('../lib/dispatcher')
const telemetry = require('../lib/telemetry')
const { UnplayableFileError, UnplayableTorrentError } = require('../lib/errors')
const sound = require('../lib/sound')
const TorrentPlayer = require('../lib/torrent-player')
const TorrentSummary = require('../lib/torrent-summary')
const Playlist = require('../lib/playlist')
const Bookmarks = require('../lib/bookmarks')
const State = require('../lib/state')
const FFmpeg = require('../lib/ffmpeg')
const Transcoder = require('../lib/transcoder')
const FramePlayer = require('../lib/frame-player')
const MpvPlayer = require('../lib/mpv-player')
const PipWindow = require('../lib/pip-window')
const FileServer = require('../lib/file-server')

// Controls playback of torrents and files within torrents
// both local (<video>,<audio>,external player) and remote (cast)
module.exports = class PlaybackController {
  constructor (state, config, update) {
    this.state = state
    this.config = config
    this.update = update
  }

  // Play a file in a torrent.
  // * Start torrenting, if necessary
  // * Stream, if not already fully downloaded
  // * If no file index is provided, restore the most recently viewed file or autoplay the first
  // * If startTime (seconds) is given, start exactly there (eg. a bookmark)
  playFile (infoHash, index /* optional */, startTime /* optional */) {
    const state = this.state

    // Something is playing in the mini player. Same file (or same torrent with
    // no particular file asked for): just make it big again, keep playing.
    // Anything else: stop it first, then play the new file.
    const isMiniSame = state.playing.mini && state.playing.infoHash === infoHash &&
      (index === undefined || index === state.playing.fileIndex)
    if (state.playing.mini && !isMiniSame) this.closePlayer()

    if (!isMiniSame) this.pauseActiveTorrents(infoHash)

    if (state.location.url() === 'player') {
      this.updatePlayer(infoHash, index, false, (err) => {
        if (err) dispatch('error', err)
        else this.play()
      }, startTime)
    } else {
      let initialized = false
      state.location.go({
        url: 'player',
        setup: (cb) => {
          // Back to a video that kept playing in the mini player (eg. by
          // pressing Forward, or clicking the mini player)
          if (state.playing.mini && state.playing.infoHash === infoHash) {
            initialized = true
            // If this threw, location-history would never finish navigating
            // and no other screen (or video) could be opened again
            try {
              this.expandPlayer()
              if (Number.isFinite(startTime)) {
                this.skipTo(startTime)
                this.play()
              }
            } catch (err) {
              console.error(err)
            }
            return cb(null)
          }

          const torrentSummary = TorrentSummary.getByKey(state, infoHash)

          if (index === undefined || initialized) index = torrentSummary.mostRecentFileIndex
          if (index === undefined) index = torrentSummary.files.findIndex(TorrentPlayer.isPlayable)
          if (index === undefined) return cb(new UnplayableTorrentError())

          initialized = true

          // Always finish navigating, even if opening the player throws.
          // Otherwise location-history stays stuck and nothing opens again.
          let finished = false
          const done = (err) => {
            if (finished) return
            finished = true
            cb(err)
          }
          try {
            this.openPlayer(infoHash, index, (err) => {
              if (!err) this.play()
              done(err)
            }, startTime)
          } catch (err) {
            console.error(err)
            done(err)
          }
        },
        destroy: () => this.leavePlayer()
      }, (err) => {
        if (err) dispatch('error', err)
      })
    }
  }

  // Open a file in OS default app.
  openPath (infoHash, index) {
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    const filePath = path.join(
      torrentSummary.path,
      torrentSummary.files[index].path)
    ipcRenderer.send('openPath', filePath)
  }

  // Toggle (play or pause) the currently playing media
  playPause () {
    const state = this.state
    if (!this.isPlayerActive()) return

    // force rerendering if window is hidden,
    // in order to bypass `raf` and play/pause media immediately
    const mediaTag = getMainMedia()
    if (!state.window.isVisible && mediaTag) {
      if (state.playing.isPaused) mediaTag.play()
      else mediaTag.pause()
    }
    const framePlayer = getFramePlayer(state)
    if (!state.window.isVisible && framePlayer) framePlayer.setPaused(!state.playing.isPaused)

    if (state.playing.isPaused) this.play()
    else this.pause()
  }

  pauseActiveTorrents (infoHash) {
    // Playback Priority: pause all active torrents if needed.
    if (!this.state.saved.prefs.highestPlaybackPriority) return

    // Do not pause active torrents if playing a fully downloaded torrent.
    const torrentSummary = TorrentSummary.getByKey(this.state, infoHash)
    if (torrentSummary.status === 'seeding') return

    dispatch('prioritizeTorrent', infoHash)
  }

  // Play next file in list (if any)
  nextTrack () {
    const state = this.state
    if (Playlist.hasNext(state) && state.playing.location !== 'external') {
      this.updatePlayer(
        state.playing.infoHash, Playlist.getNextIndex(state), false, (err) => {
          if (err) dispatch('error', err)
          else this.play()
        })
    }
  }

  // Play previous track in list (if any)
  previousTrack () {
    const state = this.state
    if (Playlist.hasPrevious(state) && state.playing.location !== 'external') {
      this.updatePlayer(
        state.playing.infoHash, Playlist.getPreviousIndex(state), false, (err) => {
          if (err) dispatch('error', err)
          else this.play()
        })
    }
  }

  // Play (unpause) the current media
  play () {
    const state = this.state
    if (!state.playing.isPaused) return
    state.playing.isPaused = false
    if (isCasting(state)) {
      Cast.play()
    }
    ipcRenderer.send('onPlayerPlay')
  }

  // Pause the currently playing media
  pause () {
    const state = this.state
    if (state.playing.isPaused) return
    state.playing.isPaused = true
    if (isCasting(state)) {
      Cast.pause()
    }
    ipcRenderer.send('onPlayerPause')
    dispatch('stateSave') // Save where it is, for resuming later
  }

  // Skip specified number of seconds (backwards if negative)
  skip (time) {
    this.skipTo(this.state.playing.currentTime + time)
  }

  // Skip (aka seek) to a specific point, in seconds
  skipTo (time) {
    if (!Number.isFinite(time)) {
      console.error('Tried to skip to a non-finite time ' + time)
      return console.trace()
    }
    if (isCasting(this.state)) Cast.seek(time)
    else if (this.state.playing.transcode) dispatch('seekTranscode', time) // FFmpeg restarts there
    else this.state.playing.jumpToTime = time
  }

  // VLC-style A-B loop. First press marks A, the second marks B and starts
  // looping between them, the third clears both.
  toggleABLoop () {
    const state = this.state
    if (!this.isPlayerActive() || isCasting(state) || state.playing.location !== 'local') return
    const now = getMediaTime(state)
    if (!Number.isFinite(now)) return

    const loop = state.playing.loop
    if (loop.a === null) {
      loop.a = now
    } else if (loop.b === null) {
      if (Math.abs(now - loop.a) < 0.1) return // Too short to loop
      // B before A: swap them, like VLC
      loop.b = Math.max(now, loop.a)
      loop.a = Math.min(now, loop.a)
      this.watchABLoop()
    } else {
      this.clearABLoop()
    }
    this.update()
  }

  // Bookmarks the current position of the playing file
  addBookmark () {
    const state = this.state
    if (!this.isPlayerActive() || state.playing.fileIndex === null) return
    const torrentSummary = TorrentSummary.getByKey(state, state.playing.infoHash)
    if (!torrentSummary) return
    const time = isCasting(state) ? state.playing.currentTime : getMediaTime(state)
    if (Bookmarks.addBookmark(torrentSummary, state.playing.fileIndex, time)) {
      dispatch('stateSave')
    }
    this.update()
  }

  clearABLoop () {
    this.state.playing.loop = { a: null, b: null }
  }

  // timeupdate only fires about 4 times a second, too coarse to loop at B
  // precisely, so check often while a loop is set
  watchABLoop () {
    if (this.abLoopTimer) return
    this.abLoopTimer = setInterval(() => {
      const loop = this.state.playing.loop
      const media = getMainMedia()
      const hasMedia = media || getFramePlayer(this.state)
      if (!loop || loop.a === null || loop.b === null || !hasMedia) {
        clearInterval(this.abLoopTimer)
        this.abLoopTimer = null
        return
      }
      const transcode = this.state.playing.transcode
      if (transcode) {
        // Played through FFmpeg: seeking restarts the stream, so wait for it
        if (transcode.status !== 'ready') return
        if (getMediaTime(this.state) >= loop.b || (media && media.ended)) this.skipTo(loop.a)
        return
      }
      if (media.currentTime >= loop.b || media.ended) {
        media.currentTime = loop.a
        if (!this.state.playing.isPaused && media.paused) media.play().catch(() => {})
      }
    }, 20)
  }

  // Show video preview
  preview (x) {
    if (!Number.isFinite(x)) {
      console.error('Tried to preview a non-finite position ' + x)
      return console.trace()
    }
    this.state.playing.previewXCoord = x
  }

  // Hide video preview
  clearPreview () {
    this.state.playing.previewXCoord = null
  }

  // Change playback speed. 1 = faster, -1 = slower
  // Playback speed ranges from 16 (fast forward) to 1 (normal playback)
  // to 0.25 (quarter-speed playback), then goes to -0.25, -0.5, -1, -2, etc
  // until -16 (fast rewind)
  changePlaybackRate (direction) {
    const state = this.state
    let rate = state.playing.playbackRate
    if (direction > 0 && rate < 2) {
      rate += 0.25
    } else if (direction < 0 && rate > 0.25 && rate <= 2) {
      rate -= 0.25
    } else if (direction > 0 && rate >= 1 && rate < 16) {
      rate *= 2
    } else if (direction < 0 && rate > 1 && rate <= 16) {
      rate /= 2
    }
    state.playing.playbackRate = rate
    if (isCasting(state) && !Cast.setRate(rate)) {
      state.playing.playbackRate = 1
    }
    // Wait a bit before we hide the controls and header again
    state.playing.mouseStationarySince = new Date().getTime()
  }

  // Change the volume, in range [0, 1], by some amount
  // For example, volume muted (0), changeVolume (0.3) increases to 30% volume
  changeVolume (delta) {
    // change volume with delta value
    this.setVolume(this.state.playing.volume + delta)
  }

  // Set the volume to some value in [0, 1]
  setVolume (volume) {
    // check if its in [0.0 - 1.0] range
    volume = Math.max(0, Math.min(1, Number(volume)))
    if (!Number.isFinite(volume)) return

    const state = this.state
    if (isCasting(state)) {
      Cast.setVolume(volume)
    } else {
      state.playing.volume = volume // The <video> tag follows it: see renderMedia
    }

    // Remember it for the next video, and the next time the app starts
    if (state.saved.prefs.volume !== volume) {
      state.saved.prefs.volume = volume
      dispatch('stateSave')
    }
  }

  // Hide player controls while playing video, if the mouse stays still for a while
  // Never hide the controls when:
  // * The mouse is over the controls or we're scrubbing (see CSS)
  // * The video is paused
  // * The video is playing remotely on Chromecast or Airplay
  showOrHidePlayerControls () {
    const state = this.state
    const hideControls = state.shouldHidePlayerControls()

    if (hideControls !== state.playing.hideControls) {
      state.playing.hideControls = hideControls
      return true
    }
    return false
  }

  // Opens the video player to a specific torrent
  openPlayer (infoHash, index, cb, startTime) {
    const state = this.state
    const torrentSummary = TorrentSummary.getByKey(state, infoHash)

    state.playing.infoHash = torrentSummary.infoHash
    state.playing.isReady = false

    // Start at the volume the user last picked (saved across restarts)
    const volume = state.saved.prefs.volume
    if (Number.isFinite(volume)) state.playing.volume = Math.max(0, Math.min(1, volume))

    // update UI to show pending playback
    sound.play('PLAY')

    this.startServer(torrentSummary, index)
    ipcRenderer.send('onPlayerOpen')
    this.updatePlayer(infoHash, index, true, cb, startTime)
  }

  // Starts a server for the player to stream the torrent's files from.
  // Playing doesn't change whether a torrent is running (seeding or
  // downloading):
  //   * Running: stream from it (WebTorrent's server).
  //   * Paused, and the file is fully downloaded: play it from disk (see
  //     file-server.js). The torrent stays paused.
  //   * Paused, and the file isn't downloaded yet: it can only be played by
  //     downloading it, so the torrent has to start.
  startServer (torrentSummary, index) {
    const state = this.state
    const isRunning = torrentSummary.status !== 'paused'

    if (!isRunning && FileServer.isComplete(torrentSummary, index)) {
      ipcRenderer.once('wt-server-running', () => { state.playing.isReady = true })
      FileServer.start(torrentSummary, (serverInfo) => {
        if (state.playing.infoHash !== torrentSummary.infoHash) return FileServer.stop()
        // Like WebTorrent's server: the player, FFmpeg, external players and
        // casting all wait for this (see torrentServerRunning)
        ipcRenderer.emit('wt-server-running', {}, serverInfo)
        dispatch('update')
      })
      return
    }

    if (!isRunning) {
      dispatch('startTorrentingSummary', torrentSummary.torrentKey)
      ipcRenderer.once('wt-ready-' + torrentSummary.infoHash, () => onTorrentReady())
    } else {
      onTorrentReady()
    }

    function onTorrentReady () {
      ipcRenderer.send('wt-start-server', torrentSummary.infoHash)
      ipcRenderer.once('wt-server-running', () => { state.playing.isReady = true })
    }
  }

  // Called each time the current file changes
  updatePlayer (infoHash, index, resume, cb, startTime) {
    const state = this.state

    const torrentSummary = TorrentSummary.getByKey(state, infoHash)
    const fileSummary = torrentSummary.files[index]

    if (!TorrentPlayer.isPlayable(fileSummary)) {
      torrentSummary.mostRecentFileIndex = undefined
      return cb(new UnplayableFileError())
    }

    torrentSummary.mostRecentFileIndex = index

    // Playing from disk, but this file isn't downloaded yet: it can only come
    // from the torrent (see startServer)
    if (state.server && state.server.fromDisk && !FileServer.isComplete(torrentSummary, index)) {
      FileServer.stop()
      state.server = null
      this.startServer(torrentSummary, index)
    }

    // A loop is for one file only
    if (state.playing.fileIndex !== index || state.playing.infoHash !== infoHash) {
      this.clearABLoop()
    }

    // Stop any FFmpeg stream of the previous file
    Transcoder.stopAll()
    state.playing.transcode = null

    // update state
    state.playing.infoHash = infoHash
    state.playing.fileIndex = index
    state.playing.fileName = fileSummary.name
    state.playing.type = TorrentPlayer.isVideo(fileSummary)
      ? 'video'
      : TorrentPlayer.isAudio(fileSummary)
        ? 'audio'
        : 'other'

    // pick up where we left off
    let jumpToTime = 0
    if (resume && fileSummary.currentTime) {
      const fraction = fileSummary.currentTime / fileSummary.duration
      const secondsLeft = fileSummary.duration - fileSummary.currentTime
      if (fraction < 0.9 && secondsLeft > 10) {
        jumpToTime = fileSummary.currentTime
      }
    }
    if (Number.isFinite(startTime)) jumpToTime = startTime
    state.playing.jumpToTime = jumpToTime
    state.playing.startTime = jumpToTime // In case it ends up played through FFmpeg

    // if it's audio, parse out the metadata (artist, title, etc)
    if (torrentSummary.status === 'paused') {
      ipcRenderer.once('wt-ready-' + torrentSummary.infoHash, getAudioMetadata)
    } else {
      getAudioMetadata()
    }

    function getAudioMetadata () {
      if (state.playing.type === 'audio') {
        ipcRenderer.send('wt-get-audio-metadata', torrentSummary.infoHash, index)
      }
    }

    // if it's video, check for subtitles files that are done downloading
    dispatch('checkForSubtitles')

    // enable previously selected subtitle track
    if (fileSummary.selectedSubtitle) {
      dispatch('addSubtitles', [fileSummary.selectedSubtitle], true)
    }

    state.window.title = fileSummary.name

    // play in VLC if set as default player (Preferences / Playback / Play in VLC)
    if (this.state.saved.prefs.openExternalPlayer) {
      dispatch('openExternalPlayer')
      this.update()
      cb()
      return
    }

    // Formats Chromium never plays, or files that needed FFmpeg before: go
    // straight to FFmpeg (or mpv), if there is one (otherwise Chromium tries,
    // and fails with the usual "can't play" dialog)
    if ((Transcoder.isAlwaysConverted(fileSummary.name) || fileSummary.needsFFmpeg) &&
        state.playing.type !== 'other' && (FFmpeg.find(state.saved.prefs.ffmpegPath) ||
        (state.playing.type === 'video' && MpvPlayer.canPlay(state.saved.prefs)))) {
      dispatch('startTranscode', { forceConvert: fileSummary.needsFFmpeg === 'convert' })
    }

    // otherwise, play the video
    this.update()

    ipcRenderer.send('onPlayerUpdate', Playlist.hasNext(state), Playlist.hasPrevious(state))
    cb()
  }

  // Is something playing, either on the player screen or in the mini player?
  isPlayerActive () {
    return this.state.location.url() === 'player' || this.state.playing.mini
  }

  // Called when leaving the player screen (Back, Esc, opening Preferences...).
  // Keeps playing in the mini player when possible, otherwise stops playback.
  leavePlayer () {
    const state = this.state
    // (The custom picture-in-picture window is the mini player, moved out)
    const canMini = (state.saved.prefs.miniPlayer !== false || state.playing.customPip) &&
      !state.playing.closeOnLeave &&
      state.playing.location === 'local' && // Not casting, VLC, or an error
      state.playing.infoHash != null
    // An exception here would leave location-history stuck mid-navigation,
    // so that nothing could be opened again. Fall back to closing the player.
    try {
      if (canMini) return this.enterMiniPlayer()
    } catch (err) {
      console.error('Could not open the mini player', err)
    }
    try {
      this.closePlayer()
    } catch (err) {
      console.error('Could not close the player', err)
    }
  }

  enterMiniPlayer () {
    console.log('enterMiniPlayer')
    const state = this.state
    state.playing.mini = true
    state.playing.previewXCoord = null
    state.playing.mouseStationarySince = 0

    // Give the window back its normal size, but remember nothing: the user may
    // resize it while browsing, and closing the mini player shouldn't undo that
    if (state.window.isFullScreen) dispatch('toggleFullScreen', false)
    restoreBounds(state)
    state.window.bounds = null
    state.window.title = this.config.APP_WINDOW_TITLE

    this.update()
  }

  // Mini player -> player screen
  expandPlayer () {
    console.log('expandPlayer')
    const state = this.state
    state.playing.mini = false
    state.playing.mouseStationarySince = new Date().getTime()
    const fileSummary = state.getPlayingFileSummary()
    if (fileSummary) state.window.title = fileSummary.name
    // Back to the player's size (see setDimensions in main.js). The video's
    // size is known from when it started playing.
    if (state.playing.type === 'video' && state.playing.location === 'local' && state.playing.videoSize) {
      dispatch('setDimensions', state.playing.videoSize)
    }
  }

  // Mini player: click to go back to the player screen
  expandMiniPlayer () {
    const state = this.state
    if (!state.playing.mini) return
    this.playFile(state.playing.infoHash, state.playing.fileIndex)
  }

  // Player screen <-> mini player
  toggleMiniPlayer () {
    const state = this.state
    if (state.playing.mini) this.expandMiniPlayer()
    else if (state.location.url() === 'player') dispatch('backToList')
  }

  // Stops playback wherever it is: the player screen or the mini player
  stopPlayback () {
    const state = this.state
    if (state.location.url() === 'player') {
      // Leaving the screen runs leavePlayer(), which then closes for real
      state.playing.closeOnLeave = true
      dispatch('backToList')
    } else if (state.playing.mini) {
      this.closePlayer()
    }
    // Don't let Forward bring back a video the user closed
    state.location.clearForward('player')
  }

  // The window was closed (to the tray, or with "Hide to tray"): stop playing,
  // instead of going on in the hidden mini player. Except in a
  // picture-in-picture window, which is still there to see.
  windowHidden () {
    const state = this.state
    if (this.isPlayerActive() && !state.playing.customPip && !document.pictureInPictureElement) {
      this.stopPlayback()
    }
    dispatch('backToList')
  }

  // Picture-in-picture: a floating, always-on-top video window. Custom (our
  // own window, with all the player's controls) or native (Chromium's, with
  // basic controls), as set in Preferences.
  togglePictureInPicture () {
    const state = this.state
    if (state.playing.customPip) return this.exitCustomPip(state.playing.pipFromPlayer)
    // (Chromium's own picture-in-picture needs a <video>: decoded video is
    // drawn on a <canvas>)
    if (!document.pictureInPictureElement &&
        (state.saved.prefs.pipMode !== 'native' || getFramePlayer(state))) {
      return this.enterCustomPip()
    }
    this.toggleNativePictureInPicture()
  }

  // The player moves into its own small window; the main window goes back to
  // the list (the player is then the mini player, in that window)
  enterCustomPip () {
    const state = this.state
    if (state.playing.type !== 'video' || state.playing.location !== 'local') return
    if (!this.isPlayerActive()) return

    const video = getMainVideo()
    const framePlayer = getFramePlayer(state)
    const time = getMediaTime(state)
    const aspectRatio = framePlayer && framePlayer.geo
      ? framePlayer.geo.displayWidth / framePlayer.geo.displayHeight
      : video && video.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9
    try {
      PipWindow.open({
        aspectRatio,
        onKeydown: (e) => dispatch('pipKeydown', e),
        onClosed: () => this.exitCustomPip(false, true),
        onDoubleClick: () => this.exitCustomPip(true)
      })
    } catch (err) {
      return dispatch('error', err.message)
    }
    state.playing.customPip = true
    state.playing.pipFromPlayer = state.location.url() === 'player'
    state.playing.previewXCoord = null
    // The <video> is created anew in the other window: carry on from here
    this.reloadMediaAt(time)
    if (state.location.url() === 'player') dispatch('backToList')
    else this.update()
  }

  // Back from the custom picture-in-picture window: to the player screen
  // (expand), or the mini player
  exitCustomPip (expand, alreadyClosed) {
    const state = this.state
    if (!state.playing.customPip) return
    const time = getMediaTime(state) // Before the window (and its <video>) goes
    state.playing.customPip = false
    if (!alreadyClosed) PipWindow.close()
    this.reloadMediaAt(time)
    if (expand) {
      ipcRenderer.send('show')
      this.expandMiniPlayer()
    }
    this.update()
  }

  // A new <video> tag (eg. in another window): start it where the old one was
  reloadMediaAt (time) {
    if (!Number.isFinite(time)) return
    const transcode = this.state.playing.transcode
    if (transcode && transcode.mode === 'mpv') return // Keeps playing, wherever it's shown
    if (transcode) dispatch('seekTranscode', time)
    else this.state.playing.jumpToTime = time
  }

  toggleNativePictureInPicture () {
    const state = this.state
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch((err) => console.error(err))
      return
    }
    if (!document.pictureInPictureEnabled) {
      return dispatch('error', 'Picture-in-picture is not supported')
    }
    const video = getMainVideo()
    if (!video || state.playing.type !== 'video' || state.playing.location !== 'local') return

    video.addEventListener('leavepictureinpicture', () => {
      state.playing.isPip = false
      state.playing.pipLeftAt = Date.now()
      // The video stays where it was (mini or full player). Chromium leaves a
      // paused video blank after picture-in-picture until it decodes a new
      // frame, so ask for one by seeking to where it already is.
      setTimeout(() => {
        if (video.isConnected && video.paused && Number.isFinite(video.currentTime)) {
          video.currentTime = video.currentTime // eslint-disable-line no-self-assign
        }
        this.update()
      }, 50)
      this.update()
    }, { once: true })
    video.requestPictureInPicture()
      .then(() => {
        state.playing.isPip = true
        this.update()
      })
      .catch((err) => dispatch('error', 'Could not start picture-in-picture: ' + err.message))
  }

  // The <video> element paused on its own because the picture-in-picture
  // window was closed. Keep our state in sync, or the next update() would
  // resume it. (Other pauses, eg. switching files, are ours to manage.)
  mediaPaused () {
    const state = this.state
    const fromPip = state.playing.isPip || Date.now() - (state.playing.pipLeftAt || 0) < 1000
    const video = getMainVideo()
    if (fromPip && video && video.paused && !video.ended) this.pause()
  }

  // The file played to the end
  mediaEnded () {
    const state = this.state
    // A-B loop with B at the very end: go back to A instead of moving on
    const loop = state.playing.loop
    if (loop.a !== null && loop.b !== null) {
      this.skipTo(loop.a)
      return
    }
    if (Playlist.hasNext(state)) {
      this.nextTrack()
    } else {
      // When the last video completes, pause the video instead of looping
      state.playing.isPaused = true
      if (state.window.isFullScreen) dispatch('toggleFullScreen')
    }
  }

  closePlayer () {
    console.log('closePlayer')

    // Save where it is, for resuming later (the position is kept on the file
    // summary as it plays, but only written to disk when the state is saved)
    dispatch('stateSave')

    // Close the picture-in-picture window, if any
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => {})
    }
    PipWindow.close()

    // Quit any external players, like Chromecast/Airplay/etc or VLC
    const state = this.state
    if (isCasting(state)) {
      Cast.stop()
    }
    if (state.playing.location === 'external') {
      ipcRenderer.send('quitExternalPlayer')
    }

    if (!state.playing.isReady) telemetry.logPlayAttempt('abandoned') // user gave up waiting

    // Stop FFmpeg, if it was converting
    Transcoder.stopAll()

    // Reset the window contents back to the home screen
    state.playing = State.getDefaultPlayState()
    state.server = null

    // Reset the window size and location back to where it was
    if (state.window.isFullScreen) {
      dispatch('toggleFullScreen', false)
    }
    restoreBounds(state)

    // Stop the server the player streamed from (WebTorrent's, or the one
    // serving files from disk)
    ipcRenderer.send('wt-stop-server')
    FileServer.stop()

    ipcRenderer.send('onPlayerClose')

    // Playback Priority: resume previously paused downloads.
    if (this.state.saved.prefs.highestPlaybackPriority) {
      dispatch('resumePausedTorrents')
    }

    this.update()
  }
}

// The main <video> element (not the hidden one used for scrubber thumbnails)
function getMainVideo () {
  return PipWindow.getDocument().querySelector('.player .letterbox video')
}

// Where the playing file is, in seconds: the <video> tag's clock, plus where
// the stream started when it's played through FFmpeg
function getMediaTime (state) {
  const framePlayer = getFramePlayer(state)
  if (framePlayer) return framePlayer.getTime()
  const media = getMainMedia()
  if (!media) return state.playing.currentTime
  const transcode = state.playing.transcode
  if (!transcode) return media.currentTime
  // Until the <video> tag switches to the new stream, its clock is the old one's
  if (transcode.status !== 'ready' || media.src !== transcode.url) return state.playing.currentTime
  return transcode.offset + media.currentTime
}

// Video that isn't in a <video> tag: decoded by FFmpeg and drawn on a <canvas>
// (see frame-player.js), or played by mpv (see mpv-player.js)
function getFramePlayer (state) {
  const transcode = state.playing.transcode
  if (transcode && transcode.mode === 'mpv') return MpvPlayer.getActive()
  return (transcode && transcode.mode === 'decode' && FramePlayer.getActive()) || null
}

// The main <video> or <audio> element
function getMainMedia () {
  return PipWindow.getDocument().querySelector('.player .letterbox video, .player .letterbox audio')
}

// Checks whether we are connected and already casting
// Returns false if we not casting (state.playing.location === 'local')
// or if we're trying to connect but haven't yet ('chromecast-pending', etc)
function isCasting (state) {
  return state.playing.location === 'chromecast' ||
    state.playing.location === 'airplay' ||
    state.playing.location === 'dlna'
}

// Leaving the player: remember its size, and go back to the list's (see
// setDimensions in main.js)
function restoreBounds (state) {
  ipcRenderer.send('setAspectRatio', 0)
  if (state.window.bounds) {
    rememberPlayerBounds(state)
    ipcRenderer.send('setBounds', state.window.bounds, false)
    state.window.bounds = null // At the list's size again
  }
}

function rememberPlayerBounds (state) {
  const win = require('@electron/remote').getCurrentWindow()
  if (win.isMaximized() || win.isFullScreen() || win.isMinimized() || state.window.isFullScreen) return
  state.saved.playerBounds = win.getBounds()
  dispatch('stateSave')
}
