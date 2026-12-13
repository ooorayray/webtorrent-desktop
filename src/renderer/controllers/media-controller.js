const { ipcRenderer } = require('electron')
const telemetry = require('../lib/telemetry')
const Playlist = require('../lib/playlist')
const FFmpeg = require('../lib/ffmpeg')
const Transcoder = require('../lib/transcoder')
const FramePlayer = require('../lib/frame-player')
const MpvPlayer = require('../lib/mpv-player')
const TorrentSummary = require('../lib/torrent-summary')
const { dispatch } = require('../lib/dispatcher')
const PipWindow = require('../lib/pip-window')

// Controls local play back: the <video>/<audio> tag and VLC
// Does not control remote casting (Chromecast etc)
module.exports = class MediaController {
  constructor (state) {
    this.state = state
    this.sessions = new WeakMap() // state.playing.transcode -> transcoder session
  }

  mediaSuccess () {
    telemetry.logPlayAttempt('success')
  }

  mediaStalled () {
    this.state.playing.isStalled = true
  }

  mediaError (error) {
    const state = this.state
    if (state.location.url() !== 'player' && !state.playing.mini) return
    if (state.playing.location !== 'local') return

    const tc = state.playing.transcode
    // mpv couldn't play it: try FFmpeg
    if (tc && tc.mode === 'mpv') {
      console.warn('mpv failed: ' + error)
      if (!this.findFFmpeg()) return this.showUnsupported(error)
      return this.startTranscode({ noMpv: true, startTime: state.playing.currentTime })
    }

    // The stream is being (re)started: errors are from the one it replaces
    if (tc && tc.status !== 'ready') return

    // Chromium can't play it: use mpv instead, if it's on
    if (!tc && this.canUseMpv()) {
      return this.startTranscode(isDecodeErrorPartway() ? { startTime: state.playing.currentTime } : {})
    }

    // Chromium can't play it: convert it with FFmpeg, if there is one
    if (!tc && this.findFFmpeg()) {
      // Damaged partway through: re-wrapping it would fail at the same place
      // (Chromium still decodes it), but FFmpeg's decoder gets past it. Go on
      // from there.
      if (isDecodeErrorPartway()) {
        return this.startTranscode({ forceConvert: true, startTime: state.playing.currentTime })
      }
      return this.startTranscode()
    }

    // The re-wrapped video didn't play after all: convert it too
    if (tc && tc.copyVideo && !tc.forceConvert) {
      return this.startTranscode({ forceConvert: true, startTime: state.playing.currentTime })
    }

    // Decoding it failed: try converting it instead
    if (tc && tc.mode === 'decode') {
      console.warn('Decoding failed, converting instead: ' + error)
      return this.startTranscode({ forceConvert: true, noDecode: true, startTime: state.playing.currentTime })
    }

    this.showUnsupported(error, tc && tc.error)
  }

  // "Can't play this file": offers VLC (or the external player), and to
  // download FFmpeg if there's none
  showUnsupported (error, ffmpegError) {
    const state = this.state
    telemetry.logPlayAttempt('error')
    state.playing.location = 'error'
    if (state.playing.transcode) state.playing.transcode.status = 'failed'
    ipcRenderer.send('checkForExternalPlayer', state.saved.prefs.externalPlayerPath)
    ipcRenderer.once('checkForExternalPlayer', (e, isInstalled) => {
      const download = !this.findFFmpeg() && FFmpeg.canDownload()
      state.modal = {
        id: 'unsupported-media-modal',
        error,
        ffmpegError,
        externalPlayerInstalled: isInstalled,
        ffmpegDownloadSizeMB: download ? download.sizeMB : null
      }
      dispatch('update')
    })
  }

  findFFmpeg () {
    return FFmpeg.find(this.state.saved.prefs.ffmpegPath)
  }

  canUseMpv () {
    return this.state.playing.type === 'video' && MpvPlayer.canPlay(this.state.saved.prefs)
  }

  // Plays the current file through FFmpeg (see transcoder.js), or with mpv if
  // it's on (see mpv-player.js).
  //   startTime: where to start, in seconds (default: where playback was asked
  //              to start, eg. a resume point or bookmark)
  //   forceConvert: convert the video even if it looks playable
  //   noDecode: convert video Chromium can't decode, even if the preference
  //             is to decode it (see frame-player.js)
  //   noMpv: use FFmpeg even if mpv is on
  startTranscode ({ startTime, forceConvert, noDecode, noMpv } = {}) {
    const state = this.state
    const playing = state.playing
    const useMpv = !noMpv && this.canUseMpv()
    const ffmpeg = this.findFFmpeg()
    if (!ffmpeg && !useMpv) return this.showUnsupported('FFmpeg was not found')
    if (!['video', 'audio'].includes(playing.type)) return

    let start = 0
    if (Number.isFinite(startTime)) start = startTime
    else if (playing.jumpToTime != null) start = playing.jumpToTime
    else if (Number.isFinite(playing.startTime)) start = playing.startTime
    playing.jumpToTime = null

    Transcoder.stopAll()
    removeFileSubtitles(playing.subtitles)
    const tc = { status: 'starting', offset: start, seq: 0, url: null, mode: null, copyVideo: false, forceConvert: !!forceConvert }
    playing.transcode = tc
    playing.location = 'local'

    const begin = () => {
      if (Number.isFinite(tc.startAt)) start = tc.startAt
      if (useMpv) return this.startMpv(tc, start)
      Transcoder.createSession({
        ffmpegPath: ffmpeg.path,
        input: Playlist.getCurrentLocalURL(state),
        type: playing.type,
        forceConvert,
        decode: !noDecode && state.saved.prefs.ffmpegDecode !== false
      }, (err, session) => {
        if (state.playing.transcode !== tc) return // Moved on to another file
        if (err) {
          console.error('FFmpeg could not play the file', err)
          return this.showUnsupported('FFmpeg could not read this file', err.message)
        }
        this.sessions.set(tc, session)
        tc.mode = session.mode
        tc.copyVideo = session.copyVideo
        tc.hasAudio = session.hasAudio
        tc.duration = session.duration
        if (session.duration) playing.duration = session.duration

        // Audio tracks: one at a time (see transcoder.js), from the menu
        playing.audioTracks.tracks = session.info.audio.map((track, i) => ({
          label: (track.language ? track.language.toUpperCase() : 'Track ' + (i + 1)) + ' (' + track.codec + ')',
          language: track.language
        }))
        if (playing.audioTracks.selectedIndex >= playing.audioTracks.tracks.length) {
          playing.audioTracks.selectedIndex = 0
        }

        this.rememberNeedsFFmpeg(forceConvert ? 'convert' : true)
        if (session.mode === 'decode') this.createFramePlayer(tc, session)
        this.seekTranscode(Number.isFinite(tc.startAt) ? tc.startAt : start)
      })
    }
    if (state.server) begin()
    else ipcRenderer.once('wt-server-running', begin)
  }

  // Next time, skip trying to play the file without FFmpeg (or mpv)
  // ('convert': nor re-wrapped, which failed)
  rememberNeedsFFmpeg (needs) {
    const { state } = this
    const torrentSummary = TorrentSummary.getByKey(state, state.playing.infoHash)
    const file = torrentSummary && torrentSummary.files && torrentSummary.files[state.playing.fileIndex]
    if (file && file.needsFFmpeg !== 'convert' && file.needsFFmpeg !== needs) {
      file.needsFFmpeg = needs
      dispatch('stateSave')
    }
  }

  // Plays the file with mpv (see mpv-player.js)
  startMpv (tc, start) {
    const { state } = this
    const { playing } = state
    if (playing.transcode !== tc) return // Moved on to another file
    const current = () => playing.transcode === tc
    tc.mode = 'mpv'
    tc.hasAudio = true
    const player = MpvPlayer.create({
      libraryPath: state.saved.prefs.mpvPath,
      input: Playlist.getCurrentLocalURL(state),
      start,
      volume: playing.volume,
      rate: playing.playbackRate > 0 ? playing.playbackRate : 1,
      paused: playing.isPaused
    }, {
      onReady: () => {
        if (!current()) return
        tc.status = 'ready'
        this.rememberNeedsFFmpeg(true)
        dispatch('mediaSuccess')
        // Fit the window to the video, like onLoadedMetadata in player-page.js
        const dimensions = { width: player.geo.displayWidth, height: player.geo.displayHeight }
        tc.width = dimensions.width
        tc.height = dimensions.height
        if (!playing.mini && !playing.windowFitted) {
          playing.windowFitted = true
          dispatch('setDimensions', dimensions)
        }
        dispatch('update')
      },
      onTracks: (tracks) => {
        if (!current()) return
        if (!tracks.some((track) => track.type === 'video')) {
          return dispatch('mediaError', 'No video in this file')
        }
        const audio = tracks.filter((track) => track.type === 'audio')
        playing.audioTracks.tracks = audio.map((track, i) => ({
          label: getTrackLabel(track, i) + ` (${track.codec})`,
          language: track.lang,
          mpvId: track.id
        }))
        playing.audioTracks.selectedIndex = Math.max(0, audio.findIndex((track) => track.selected))
        addFileSubtitles(playing.subtitles, tracks.filter((track) => track.type === 'sub'))
        dispatch('update')
      },
      onTimeUpdate: () => current() && dispatch('mediaTimeUpdate'),
      onStalled: () => current() && dispatch('mediaStalled'),
      onEnded: () => current() && dispatch('mediaEnded'),
      onError: (message) => {
        if (current()) dispatch('mediaError', message)
      }
    })
    tc.offset = 0
    playing.currentTime = start
    dispatch('update')
  }

  // Video Chromium can't decode, decoded by FFmpeg and drawn by us
  createFramePlayer (tc, session) {
    const playing = this.state.playing
    const current = () => playing.transcode === tc
    const player = FramePlayer.create(session, {
      onReady: () => {
        if (!current()) return
        dispatch('mediaSuccess')
        // Fit the window to the video, like onLoadedMetadata in player-page.js
        if (!playing.mini && !playing.windowFitted) {
          playing.windowFitted = true
          dispatch('setDimensions', { width: player.geo.displayWidth, height: player.geo.displayHeight })
        }
      },
      onTimeUpdate: () => current() && dispatch('mediaTimeUpdate'),
      onStalled: () => current() && dispatch('mediaStalled'),
      onEnded: () => current() && dispatch('mediaEnded'),
      onError: (message) => {
        if (!current()) return
        tc.error = message
        dispatch('mediaError', message)
      }
    })
    player.setVolume(playing.volume)
    player.rate = playing.playbackRate > 0 ? playing.playbackRate : 1
    tc.width = player.geo.displayWidth
    tc.height = player.geo.displayHeight
  }

  // (Re)starts the FFmpeg stream at `time` (seconds), with the selected
  // audio track
  seekTranscode (time) {
    const playing = this.state.playing
    const tc = playing.transcode
    if (tc && tc.mode === 'mpv') {
      const player = MpvPlayer.getActive()
      if (!player) return
      player.seek(Math.min(time, (player.duration || Infinity) - 0.5))
      playing.currentTime = player.getTime()
      return dispatch('update')
    }
    const session = tc && this.sessions.get(tc)
    if (!session) {
      if (tc) tc.startAt = time // Still starting: start there
      return
    }
    const seq = ++tc.seq

    // Decoded: the player seeks exactly, no keyframe to look for
    if (tc.mode === 'decode') {
      const player = FramePlayer.getActive()
      if (!player || player.session !== session) return
      time = Math.max(0, Math.min(time, (session.duration || Infinity) - 0.5))
      player.seek(time, { audioIndex: playing.audioTracks.selectedIndex })
      tc.offset = 0
      tc.status = 'ready'
      playing.currentTime = time
      return dispatch('update')
    }
    tc.status = 'seeking'
    Transcoder.getStartTime(session, time, ({ seek, offset }) => {
      if (playing.transcode !== tc || tc.seq !== seq) return // Another seek since
      Transcoder.stopAll()
      const stream = Transcoder.openStream(session, {
        seek,
        audioIndex: playing.audioTracks.selectedIndex,
        getTime: () => {
          const media = PipWindow.getDocument().querySelector('.player .letterbox video, .player .letterbox audio')
          return media ? media.currentTime : 0
        },
        onError: (message) => {
          if (playing.transcode !== tc || tc.url !== stream.url) return
          tc.error = message
          dispatch('mediaError', message)
        }
      })
      tc.offset = offset
      tc.url = stream.url
      tc.status = 'ready'
      playing.currentTime = offset
      dispatch('update')
    })
  }

  // From the "can't play" dialog: download FFmpeg, then play with it
  downloadFFmpeg () {
    const state = this.state
    const modal = state.modal
    if (!modal || (modal.ffmpegDownload && modal.ffmpegDownload.error == null)) return
    modal.ffmpegDownload = { progress: 0 }
    let lastUpdate = 0
    FFmpeg.download((progress) => {
      modal.ffmpegDownload.progress = progress
      if (Date.now() - lastUpdate > 250) {
        lastUpdate = Date.now()
        dispatch('update')
      }
    }, (err) => {
      if (err) {
        modal.ffmpegDownload = { error: err.message }
        return dispatch('update')
      }
      if (state.modal === modal) state.modal = null
      this.startTranscode()
      dispatch('update')
    })
  }

  mediaTimeUpdate () {
    this.state.playing.lastTimeUpdate = new Date().getTime()
    this.state.playing.isStalled = false
  }

  mediaMouseMoved () {
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  controlsMouseEnter () {
    this.state.playing.mouseInControls = true
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  controlsMouseLeave () {
    this.state.playing.mouseInControls = false
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  openExternalPlayer () {
    const state = this.state
    state.playing.location = 'external'

    const onServerRunning = () => {
      state.playing.isReady = true
      telemetry.logPlayAttempt('external')

      const mediaURL = Playlist.getCurrentLocalURL(state)
      ipcRenderer.send('openExternalPlayer',
        state.saved.prefs.externalPlayerPath,
        mediaURL,
        state.window.title)
    }

    if (state.server != null) onServerRunning()
    else ipcRenderer.once('wt-server-running', onServerRunning)
  }

  externalPlayerNotFound () {
    const modal = this.state.modal
    if (modal && modal.id === 'unsupported-media-modal') {
      modal.externalPlayerNotFound = true
    }
  }
}

// 'English', 'ENG', 'Track 2'...
function getTrackLabel (track, i) {
  const language = track.lang ? track.lang.toUpperCase() : null
  if (track.title) return language ? `${language}: ${track.title}` : track.title
  return language || 'Track ' + (i + 1)
}

// The subtitles inside the file, which only mpv can show, in the player's menu
// along with subtitles files. (filePath tells them apart)
function addFileSubtitles (subtitles, tracks) {
  removeFileSubtitles(subtitles)
  tracks.forEach((track, i) => {
    const label = getTrackLabel(track, i)
    subtitles.tracks.push({ label, language: label, filePath: 'mpv:' + track.id, mpvId: track.id })
  })
}

function removeFileSubtitles (subtitles) {
  const selected = subtitles.tracks[subtitles.selectedIndex]
  subtitles.tracks = subtitles.tracks.filter((track) => track.mpvId == null)
  subtitles.selectedIndex = subtitles.tracks.indexOf(selected)
}

// Did the <video> or <audio> stop partway because Chromium's decoder gave up
// on damaged data? (Not a format it can't play at all)
function isDecodeErrorPartway () {
  const media = PipWindow.getDocument().querySelector('.player .letterbox video, .player .letterbox audio')
  return !!(media && media.error && media.error.code === 3 /* MEDIA_ERR_DECODE */ && media.currentTime > 0)
}
