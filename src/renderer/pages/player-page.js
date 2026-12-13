/* globals MediaMetadata */

const React = require('react')
const ReactDOM = require('react-dom')
const BitField = require('bitfield').default
const prettyBytes = require('prettier-bytes')

const TorrentSummary = require('../lib/torrent-summary')
const Playlist = require('../lib/playlist')
const { dispatch, dispatcher } = require('../lib/dispatcher')
const config = require('../../config')
const { calculateEta } = require('../lib/time')
const PreviewFrames = require('../lib/preview-frames')
const Bookmarks = require('../lib/bookmarks')
const PipWindow = require('../lib/pip-window')
const FramePlayer = require('../lib/frame-player')
const MpvPlayer = require('../lib/mpv-player')

// Shows a streaming video player. Standard features + Chromecast + Airplay
module.exports = class Player extends React.Component {
  render () {
    // Show the video as large as will fit in the window, play immediately
    // If the video is on Chromecast or Airplay, show a title screen instead
    const state = this.props.state
    const showVideo = state.playing.location === 'local'
    const showControls = state.playing.location !== 'external'

    // Custom picture-in-picture: the full player, in its own small window
    // (see pip-window.js). Rendered into that window's document.
    const pipRoot = state.playing.customPip && PipWindow.getRoot()
    if (pipRoot) {
      // Its name in the taskbar and Alt+Tab
      const pipTitle = state.playing.fileName || config.APP_WINDOW_TITLE
      const pipDocument = PipWindow.getDocument()
      if (pipDocument.title !== pipTitle) pipDocument.title = pipTitle
      return ReactDOM.createPortal(
        <div
          className={'player pip-player is-' + state.playing.type +
            (state.playing.isPaused ? ' is-paused' : '') +
            (state.shouldHidePlayerControls() ? ' hide-controls' : '')}
          onWheel={handleVolumeWheel}
          onMouseMove={dispatcher('mediaMouseMoved')}
        >
          {showVideo ? renderMedia(state) : null}
          {renderPipTopBar(state)}
          {showControls ? renderPlayerControls(state) : null}
        </div>,
        pipRoot
      )
    }

    // Mini player: same root and media element as the full player (so React
    // keeps the <video> playing), just smaller and with simpler controls
    if (this.props.mini) {
      return (
        <div
          className={'player mini is-' + state.playing.type +
            (state.playing.isPaused ? ' is-paused' : '') +
            (state.playing.isPip ? ' is-pip' : '')}
        >
          {showVideo ? renderMedia(state) : null}
          {renderMiniControls(state)}
        </div>
      )
    }

    return (
      <div
        className='player'
        onWheel={handleVolumeWheel}
        onMouseMove={dispatcher('mediaMouseMoved')}
      >
        {showVideo ? renderMedia(state) : renderCastScreen(state)}
        {showControls ? renderPlayerControls(state) : null}
      </div>
    )
  }

  onComponentWillUnmount () {
    // Unload the media element so that Chromium stops trying to fetch data
    const tag = PipWindow.getDocument().querySelector('.player .letterbox audio, .player .letterbox video')
    if (!tag) return
    tag.pause()
    tag.src = ''
    tag.load()
    navigator.mediaSession.metadata = null
  }
}

// Handles volume change by wheel
function handleVolumeWheel (e) {
  dispatch('changeVolume', (-e.deltaY | e.deltaX) / 500)
}

function renderMedia (state) {
  if (!state.server) return

  // Unfortunately, play/pause can't be done just by modifying HTML.
  // Instead, grab the DOM node and play/pause it if necessary
  // Get the <video> or <audio> tag
  // Played through FFmpeg (see transcoder.js): its stream starts at
  // transcode.offset, which is added to the <video> tag's own clock
  const transcode = state.playing.transcode
  const offset = transcode ? transcode.offset : 0
  if (transcode && transcode.mode === 'decode') return renderDecodedVideo(state, transcode)
  if (transcode && transcode.mode === 'mpv') return renderMpvVideo(state, transcode)

  // The player's own <video>, inside .letterbox: not the hidden one for the
  // scrubber's thumbnails, which exists first (with the controls), and would
  // otherwise get the resume position, while the video starts at 0
  const mediaElement = PipWindow.getDocument().querySelector('.player .letterbox ' + state.playing.type)
  if (mediaElement !== null) {
    if (navigator.mediaSession.metadata === null && mediaElement.played.length !== 0) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.playing.fileName
      })
      navigator.mediaSession.setActionHandler('pause', () => {
        dispatch('playPause')
      })
      navigator.mediaSession.setActionHandler('play', () => {
        dispatch('playPause')
      })
      if (Playlist.hasNext(state)) {
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          dispatch('nextTrack')
        })
      }
      if (Playlist.hasPrevious(state)) {
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          dispatch('previousTrack')
        })
      }
    }

    if (state.playing.isPaused && !mediaElement.paused) {
      mediaElement.pause()
    } else if (!state.playing.isPaused && mediaElement.paused) {
      mediaElement.play()
    }
    // When the user clicks or drags on the progress bar, jump to that position.
    // (Streams converted by FFmpeg seek by restarting: see seekTranscode)
    if (state.playing.jumpToTime != null && !transcode) {
      mediaElement.currentTime = state.playing.jumpToTime
      state.playing.jumpToTime = null
    }
    if (state.playing.playbackRate !== mediaElement.playbackRate) {
      mediaElement.playbackRate = state.playing.playbackRate
    }
    // Volume: state.playing.volume is what the user picked (and is saved).
    // Keep the <video> tag at it, including a new one (the mini player's, or
    // after the source changes), which starts at full volume.
    const volume = state.playing.volume
    if (Number.isFinite(volume) && Math.abs(mediaElement.volume - volume) > 0.001) {
      mediaElement.volume = volume
    }

    // Switch to the newly added subtitle track, if available
    const tracks = mediaElement.textTracks || []
    for (let j = 0; j < tracks.length; j++) {
      const isSelectedTrack = j === state.playing.subtitles.selectedIndex
      tracks[j].mode = isSelectedTrack ? 'showing' : 'hidden'
    }

    // Save video position
    const file = state.getPlayingFileSummary()
    if (!transcode) {
      file.currentTime = state.playing.currentTime = mediaElement.currentTime
      file.duration = state.playing.duration = mediaElement.duration
    } else if (transcode.status === 'ready' && mediaElement.src === transcode.url) {
      file.currentTime = state.playing.currentTime = offset + (mediaElement.currentTime || 0)
      const duration = transcode.duration || offset + mediaElement.duration
      if (Number.isFinite(duration)) file.duration = state.playing.duration = duration
    }

    // Save selected subtitle
    if (state.playing.subtitles.selectedIndex !== -1) {
      const index = state.playing.subtitles.selectedIndex
      file.selectedSubtitle = state.playing.subtitles.tracks[index].filePath
    } else if (file.selectedSubtitle != null) {
      delete file.selectedSubtitle
    }

    // Switch to selected audio track. (Through FFmpeg, the stream has only
    // the selected one: see seekTranscode)
    const audioTracks = (!transcode && mediaElement.audioTracks) || []
    for (let j = 0; j < audioTracks.length; j++) {
      const isSelectedTrack = j === state.playing.audioTracks.selectedIndex
      audioTracks[j].enabled = isSelectedTrack
    }
  }

  // Add subtitles to the <video> tag
  const trackTags = []
  if (state.playing.subtitles.selectedIndex >= 0) {
    state.playing.subtitles.tracks.forEach((track, i) => {
      const isSelected = state.playing.subtitles.selectedIndex === i
      trackTags.push(
        <track
          key={i}
          default={isSelected}
          label={track.label}
          kind='subtitles'
          src={shiftSubtitles(track.buffer, offset)}
        />
      )
    })
  }

  // Create the <audio> or <video> tag
  const MediaTagName = state.playing.type
  // (While FFmpeg restarts for a seek, the old stream keeps playing)
  const src = transcode
    ? (transcode.url || undefined)
    : Playlist.getCurrentLocalURL(state)
  const mediaTag = (
    <MediaTagName
      src={src}
      onDoubleClick={dispatcher('toggleFullScreen')}
      onClick={dispatcher('playPause')}
      onLoadedMetadata={onLoadedMetadata}
      onEnded={onEnded}
      onStalled={dispatcher('mediaStalled')}
      onError={dispatcher('mediaError')}
      onTimeUpdate={dispatcher('mediaTimeUpdate')}
      onPause={dispatcher('mediaPaused')}
      onEncrypted={dispatcher('mediaEncrypted')}
    >
      {trackTags}
    </MediaTagName>
  )

  // Show the media.
  return (
    <div
      key='letterbox'
      className='letterbox'
      onMouseMove={dispatcher('mediaMouseMoved')}
    >
      {mediaTag}
      {renderOverlay(state)}
    </div>
  )

  function onLoadedMetadata (e) {
    const mediaElement = e.target

    // check if we can decode video and audio track
    if (state.playing.type === 'video') {
      if (mediaElement.videoTracks.length === 0) {
        dispatch('mediaError', 'Video codec unsupported')
      }

      // (Through FFmpeg, a file may just have no audio)
      if (mediaElement.audioTracks.length === 0 && !(transcode && !transcode.hasAudio)) {
        dispatch('mediaError', 'Audio codec unsupported')
      }

      dispatch('mediaSuccess')

      const dimensions = {
        width: mediaElement.videoWidth,
        height: mediaElement.videoHeight
      }

      // As soon as we know the video dimensions, resize the window, but only
      // for the first video since the player opened: not when the next file
      // autoplays, and never in the mini player (the window isn't the video's)
      if (!state.playing.mini && !state.playing.windowFitted) {
        state.playing.windowFitted = true
        dispatch('setDimensions', dimensions)
      }

      // set audioTracks (through FFmpeg, they come from FFmpeg instead)
      if (transcode) return
      const tracks = []
      for (let i = 0; i < mediaElement.audioTracks.length; i++) {
        tracks.push({
          label: mediaElement.audioTracks[i].label || `Track ${i + 1}`,
          language: mediaElement.audioTracks[i].language
        })
      }

      state.playing.audioTracks.tracks = tracks
      state.playing.audioTracks.selectedIndex = 0
    }

    // check if we can decode audio track
    if (state.playing.type === 'audio') {
      if (mediaElement.audioTracks.length === 0) {
        dispatch('mediaError', 'Audio codec unsupported')
      }

      dispatch('mediaSuccess')
    }
  }

  function onEnded () {
    dispatch('mediaEnded')
  }
}

// Video Chromium can't decode: FFmpeg decodes it, and frame-player.js draws
// it on a <canvas>. Like the <video> above, the player follows the state.
function renderDecodedVideo (state, transcode) {
  const playing = state.playing
  const player = FramePlayer.getActive()
  if (player) {
    player.setPaused(playing.isPaused)
    player.setVolume(playing.volume)
    player.setRate(playing.playbackRate)
    if (transcode.status === 'ready') {
      const file = state.getPlayingFileSummary()
      file.currentTime = playing.currentTime = player.getTime()
      if (transcode.duration) file.duration = playing.duration = transcode.duration
    }
  }
  return (
    <div
      key='letterbox'
      className='letterbox'
      onMouseMove={dispatcher('mediaMouseMoved')}
    >
      <canvas
        className='decoded-video'
        ref={FramePlayer.attachCanvas}
        onClick={dispatcher('playPause')}
        onDoubleClick={dispatcher('toggleFullScreen')}
      />
      {renderOverlay(state)}
    </div>
  )
}

// Video played by mpv, in a window under this page (see mpv-player.js): the
// element is only its place. The player follows the state too.
function renderMpvVideo (state, transcode) {
  const playing = state.playing
  const player = MpvPlayer.getActive()
  if (player) {
    // Back from casting: go on from where that was
    if (playing.jumpToTime != null) {
      player.seek(playing.jumpToTime)
      playing.jumpToTime = null
    }
    player.setPaused(playing.isPaused)
    player.setVolume(playing.volume)
    player.setRate(playing.playbackRate)
    const audioTrack = playing.audioTracks.tracks[playing.audioTracks.selectedIndex]
    if (audioTrack) player.setAudioTrack(audioTrack.mpvId)
    const subtitles = playing.subtitles.tracks[playing.subtitles.selectedIndex] || null
    player.setSubtitles(subtitles)
    if (transcode.status === 'ready') {
      const file = state.getPlayingFileSummary()
      file.currentTime = playing.currentTime = player.getTime()
      if (player.duration) file.duration = playing.duration = player.duration
      // Remember a subtitles file, like renderMedia
      if (subtitles && subtitles.mpvId == null) file.selectedSubtitle = subtitles.filePath
      else delete file.selectedSubtitle
    }
  }
  return (
    <div
      key='letterbox'
      className='letterbox'
      onMouseMove={dispatcher('mediaMouseMoved')}
    >
      <div
        className='mpv-video'
        ref={MpvPlayer.attach}
        onClick={dispatcher('playPause')}
        onDoubleClick={dispatcher('toggleFullScreen')}
      />
      {renderOverlay(state)}
    </div>
  )
}

function renderOverlay (state) {
  const elems = []
  const audioMetadataElem = renderAudioMetadata(state)
  const spinnerElem = renderLoadingSpinner(state)
  if (state.playing.isPip) {
    elems.push(
      <div key='pip' className='pip-message'>
        <i className='icon'>open_in_new</i>
        <div>Playing in picture-in-picture</div>
      </div>
    )
  } else {
    if (audioMetadataElem) elems.push(audioMetadataElem)
    if (spinnerElem) elems.push(spinnerElem)
  }

  // Video fills the window, centered with black bars if necessary
  // Audio gets a static poster image and a summary of the file metadata.
  let style
  if (state.playing.type === 'audio') {
    style = { backgroundImage: cssBackgroundImagePoster(state) }
  } else if (elems.length !== 0) {
    style = { backgroundImage: cssBackgroundImageDarkGradient() }
  } else {
    // Video playing, so no spinner. No overlay needed
    return
  }

  return (
    <div key='overlay' className='media-overlay-background' style={style}>
      <div className='media-overlay'>{elems}</div>
    </div>
  )
}

/**
 * Render track or disk number string
 * @param common metadata.common part
 * @param key should be either 'track' or 'disk'
 * @return track or disk number metadata as JSX block
 */
function renderTrack (common, key) {
  // Audio metadata: track-number
  if (common[key] && common[key].no) {
    let str = `${common[key].no}`
    if (common[key].of) {
      str += ` of ${common[key].of}`
    }
    const style = { textTransform: 'capitalize' }
    return (
      <div className={`audio-${key}`}>
        <label style={style}>{key}</label> {str}
      </div>
    )
  }
}

function renderAudioMetadata (state) {
  const fileSummary = state.getPlayingFileSummary()
  if (!fileSummary.audioInfo) return
  const common = fileSummary.audioInfo.common || {}

  // Get audio track info
  const title = common.title ? common.title : fileSummary.name

  // Show a small info box in the middle of the screen with title/album/etc
  const elems = []

  // Audio metadata: artist(s)
  const artist = common.artist || common.albumartist
  if (artist) {
    elems.push((
      <div key='artist' className='audio-artist'>
        <label>Artist</label>{artist}
      </div>
    ))
  }

  // Audio metadata: disk & track-number
  const count = ['track', 'disk']
  count.forEach(key => {
    const nrElem = renderTrack(common, key)
    if (nrElem) {
      elems.push(nrElem)
    }
  })

  // Audio metadata: album
  if (common.album) {
    elems.push((
      <div key='album' className='audio-album'>
        <label>Album</label>{common.album}
      </div>
    ))
  }

  // Audio metadata: year
  if (common.year) {
    elems.push((
      <div key='year' className='audio-year'>
        <label>Year</label>{common.year}
      </div>
    ))
  }

  // Audio metadata: release information (label & catalog-number)
  if (common.label || common.catalognumber) {
    const releaseInfo = []
    if (common.label && common.catalognumber &&
      common.label.length === common.catalognumber.length) {
      // Assume labels & catalog-numbers are pairs
      for (let n = 0; n < common.label.length; ++n) {
        releaseInfo.push(common.label[0] + ' / ' + common.catalognumber[n])
      }
    } else {
      if (common.label) {
        releaseInfo.push(...common.label)
      }
      if (common.catalognumber) {
        releaseInfo.push(...common.catalognumber)
      }
    }
    elems.push((
      <div key='release' className='audio-release'>
        <label>Release</label>{releaseInfo.join(', ')}
      </div>
    ))
  }

  // Audio metadata: format
  const format = []
  fileSummary.audioInfo.format = fileSummary.audioInfo.format || ''
  if (fileSummary.audioInfo.format.container) {
    format.push(fileSummary.audioInfo.format.container)
  }
  if (fileSummary.audioInfo.format.codec &&
    fileSummary.audioInfo.format.container !== fileSummary.audioInfo.format.codec) {
    format.push(fileSummary.audioInfo.format.codec)
  }
  if (fileSummary.audioInfo.format.bitrate) {
    format.push(Math.round(fileSummary.audioInfo.format.bitrate / 1000) + ' kbit/s') // 128 kbit/s
  }
  if (fileSummary.audioInfo.format.sampleRate) {
    format.push(Math.round(fileSummary.audioInfo.format.sampleRate / 100) / 10 + ' kHz')
  }
  if (fileSummary.audioInfo.format.bitsPerSample) {
    format.push(fileSummary.audioInfo.format.bitsPerSample + '-bit')
  }
  if (format.length > 0) {
    elems.push((
      <div key='format' className='audio-format'>
        <label>Format</label>{format.join(', ')}
      </div>
    ))
  }

  // Audio metadata: comments
  if (common.comment) {
    elems.push((
      <div key='comments' className='audio-comments'>
        <label>Comments</label>{common.comment.join(' / ')}
      </div>
    ))
  }

  // Align the title with the other info, if available. Otherwise, center title
  const emptyLabel = (<label />)
  elems.unshift((
    <div key='title' className='audio-title'>
      {elems.length ? emptyLabel : undefined}{title}
    </div>
  ))

  return (<div key='audio-metadata' className='audio-metadata'>{elems}</div>)
}

function renderLoadingSpinner (state) {
  if (state.playing.isPaused) return
  const isProbablyStalled = state.playing.isStalled ||
    (new Date().getTime() - state.playing.lastTimeUpdate > 2000)
  if (!isProbablyStalled) return

  const prog = state.getPlayingTorrentSummary().progress || {}
  let fileProgress = 0
  if (prog.files) {
    const file = prog.files[state.playing.fileIndex]
    fileProgress = Math.floor(100 * file.numPiecesPresent / file.numPieces)
  }

  return (
    <div key='loading' className='media-stalled'>
      <div key='loading-spinner' className='loading-spinner' />
      <div key='loading-progress' className='loading-status ellipsis'>
        <span><span className='progress'>{fileProgress}%</span> downloaded</span>
        <span> ↓ {prettyBytes(prog.downloadSpeed || 0)}/s</span>
        <span> ↑ {prettyBytes(prog.uploadSpeed || 0)}/s</span>
      </div>
    </div>
  )
}

function renderCastScreen (state) {
  let castIcon, castType, isCast
  if (state.playing.location.startsWith('chromecast')) {
    castIcon = 'cast_connected'
    castType = 'Chromecast'
    isCast = true
  } else if (state.playing.location.startsWith('airplay')) {
    castIcon = 'airplay'
    castType = 'AirPlay'
    isCast = true
  } else if (state.playing.location.startsWith('dlna')) {
    castIcon = 'tv'
    castType = 'DLNA'
    isCast = true
  } else if (state.playing.location === 'external') {
    castIcon = 'tv'
    castType = state.getExternalPlayerName()
    isCast = false
  } else if (state.playing.location === 'error') {
    castIcon = 'error_outline'
    castType = 'Unable to Play'
    isCast = false
  }

  const isStarting = state.playing.location.endsWith('-pending')
  const castName = state.playing.castName
  const fileName = state.getPlayingFileSummary().name || ''
  let castStatus
  if (isCast && isStarting) castStatus = 'Connecting to ' + castName + '...'
  else if (isCast && !isStarting) castStatus = 'Connected to ' + castName
  else castStatus = ''

  const prog = state.getPlayingTorrentSummary().progress || {}

  // Show a nice title image, if possible
  const style = {
    backgroundImage: cssBackgroundImagePoster(state)
  }

  function renderEta (total, downloaded) {
    const missing = (total || 0) - (downloaded || 0)
    const downloadSpeed = prog.downloadSpeed || 0
    if (downloadSpeed === 0 || missing === 0) return

    const etaStr = calculateEta(missing, downloadSpeed)

    return (<span>{etaStr}</span>)
  }

  function renderDownloadProgress () {
    if (!prog.files) return

    const fileProg = prog.files[state.playing.fileIndex]
    const fileProgress = fileProg.numPiecesPresent / fileProg.numPieces
    const fileLength = state.getPlayingFileSummary().length
    const fileDownloaded = fileProgress * fileLength

    const progress = Math.round(100 * fileProgress)
    const total = prettyBytes(fileLength)
    const completed = prettyBytes(fileDownloaded)

    const downloadSpeed = prettyBytes(prog.downloadSpeed || 0)
    const uploadSpeed = prettyBytes(prog.uploadSpeed || 0)

    let sizes
    if (fileProgress < 1) {
      sizes = <span> | {completed} / {total}</span>
    } else {
      sizes = <span> | {completed}</span>
    }

    return (
      <div key='download-progress'>
        <span className='progress'>{progress}% downloaded {sizes}</span>
        <br />
        <span>↓ {downloadSpeed}/s ↑ {uploadSpeed}/s | {prog.numPeers || 0} peer(s)</span>
        <br />
        {renderEta(fileLength, fileDownloaded)}
      </div>
    )
  }

  return (
    <div key='cast' className='letterbox' style={style}>
      <div className='cast-screen'>
        <i className='icon'>{castIcon}</i>
        <div key='type' className='cast-type'>{castType}</div>
        <div key='status' className='cast-status'>{castStatus}</div>
        <div key='name' className='name'>{fileName}</div>
        {renderDownloadProgress()}
      </div>
    </div>
  )
}

function renderCastOptions (state) {
  if (!state.devices.castMenu) return

  const { location, devices } = state.devices.castMenu
  const player = state.devices[location]

  const items = devices.map((device, ix) => {
    const isSelected = player.device === device
    const name = device.name
    return (
      <li key={ix} onClick={dispatcher('selectCastDevice', ix)}>
        <i className='icon'>{isSelected ? 'radio_button_checked' : 'radio_button_unchecked'}</i>
        {' '}
        {name}
      </li>
    )
  })

  return (
    <ul key='cast-options' className='options-list'>
      {items}
    </ul>
  )
}

function renderSubtitleOptions (state) {
  const subtitles = state.playing.subtitles
  if (!subtitles.tracks.length || !subtitles.showMenu) return

  const items = subtitles.tracks.map((track, ix) => {
    const isSelected = state.playing.subtitles.selectedIndex === ix
    return (
      <li key={ix} onClick={dispatcher('selectSubtitle', ix)}>
        <i className='icon'>{'radio_button_' + (isSelected ? 'checked' : 'unchecked')}</i>
        {track.label}
      </li>
    )
  })

  const noneSelected = state.playing.subtitles.selectedIndex === -1
  const noneClass = 'radio_button_' + (noneSelected ? 'checked' : 'unchecked')
  return (
    <ul key='subtitle-options' className='options-list'>
      {items}
      <li onClick={dispatcher('selectSubtitle', -1)}>
        <i className='icon'>{noneClass}</i>
        None
      </li>
    </ul>
  )
}

function renderAudioTrackOptions (state) {
  const audioTracks = state.playing.audioTracks
  if (!audioTracks.tracks.length || !audioTracks.showMenu) return

  const items = audioTracks.tracks.map((track, ix) => {
    const isSelected = state.playing.audioTracks.selectedIndex === ix
    return (
      <li key={ix} onClick={dispatcher('selectAudioTrack', ix)}>
        <i className='icon'>{'radio_button_' + (isSelected ? 'checked' : 'unchecked')}</i>
        {track.label}
      </li>
    )
  })

  return (
    <ul key='audio-track-options' className='options-list'>
      {items}
    </ul>
  )
}

function renderPlayerControls (state) {
  const positionPercent = 100 * state.playing.currentTime / state.playing.duration
  const playbackCursorStyle = { left: 'calc(' + positionPercent + '% - 3px)' }
  const captionsClass = state.playing.subtitles.tracks.length === 0
    ? 'disabled'
    : state.playing.subtitles.selectedIndex >= 0
      ? 'active'
      : ''
  const prevClass = Playlist.hasPrevious(state) ? '' : 'disabled'
  const nextClass = Playlist.hasNext(state) ? '' : 'disabled'

  const playbackBar = (
    <div key='playback-bar' className='playback-bar'>
      {renderLoadingBar(state)}
      {renderABLoopRange(state)}
      {renderBookmarkTicks(state)}
      <div
        key='cursor'
        className='playback-cursor'
        style={playbackCursorStyle}
      />
      <div
        key='scrub-bar'
        className='scrub-bar'
        draggable='true'
        onMouseMove={handleScrubPreview}
        onMouseOut={clearPreview}
        onDragStart={handleDragStart}
        onClick={handleScrub}
        onDrag={handleScrub}
      />
    </div>
  )

  // Left: playback, volume, time, A-B loop, bookmark
  const left = [
    <i
      key='skip-previous'
      className={'icon skip-previous ' + prevClass}
      onClick={dispatcher('previousTrack')}
      role='button'
      title='Previous track (p)'
      aria-label='Previous track'
    >
      skip_previous
    </i>,

    <i
      key='play'
      className='icon play-pause'
      onClick={dispatcher('playPause')}
      role='button'
      title={(state.playing.isPaused ? 'Play' : 'Pause') + ' (Space)'}
      aria-label={state.playing.isPaused ? 'Play' : 'Pause'}
    >
      {state.playing.isPaused ? 'play_arrow' : 'pause'}
    </i>,

    <i
      key='skip-next'
      className={'icon skip-next ' + nextClass}
      onClick={dispatcher('nextTrack')}
      role='button'
      title='Next track (n)'
      aria-label='Next track'
    >
      skip_next
    </i>
  ]

  // Volume slider
  const volume = state.playing.volume
  const volumeIcon = 'volume_' + (
    volume === 0
      ? 'off'
      : volume < 0.3
        ? 'mute'
        : volume < 0.6
          ? 'down'
          : 'up'
  )
  const volumeStyle = {
    background: '-webkit-gradient(linear, left top, right top, ' +
      'color-stop(' + (volume * 100) + '%, #eee), ' +
      'color-stop(' + (volume * 100) + '%, #727272))'
  }
  left.push((
    <div key='volume' className='volume'>
      <i
        className='icon volume-icon'
        onMouseDown={handleVolumeMute}
        role='button'
        title={volume === 0 ? 'Unmute' : 'Mute'}
        aria-label={volume === 0 ? 'Unmute' : 'Mute'}
      >
        {volumeIcon}
      </i>
      <input
        className='volume-slider'
        type='range' min='0' max='1' step='0.05'
        value={volume}
        onChange={handleVolumeScrub}
        style={volumeStyle}
        title={'Volume: ' + Math.round(volume * 100) + '% (Up/Down)'}
        aria-label='Volume'
      />
    </div>
  ))

  // Playback progress
  const currentTimeStr = formatTime(state.playing.currentTime, state.playing.duration)
  const durationStr = formatTime(state.playing.duration, state.playing.duration)
  left.push((
    <span key='time' className='time'>
      {currentTimeStr} / {durationStr}
    </span>
  ))

  // Played through FFmpeg
  const transcode = state.playing.transcode
  if (transcode && state.playing.location === 'local') {
    const label = transcode.status !== 'ready'
      ? (transcode.mode === 'mpv' ? 'mpv...' : 'FFmpeg...')
      : transcode.mode === 'mpv' ? 'mpv' : transcode.mode === 'convert' ? 'Converting' : transcode.mode === 'decode' ? 'Decoding' : 'FFmpeg'
    const title = transcode.mode === 'mpv'
      ? 'WebTorrent can\'t play this video by itself, so mpv plays it'
      : transcode.mode === 'convert'
        ? 'WebTorrent can\'t play this video by itself, so FFmpeg converts it as it plays'
        : transcode.mode === 'decode'
          ? 'WebTorrent can\'t decode this video by itself, so FFmpeg decodes it and WebTorrent draws the frames (nothing is converted)'
          : 'FFmpeg re-wraps this file as it plays (the video is unchanged), so WebTorrent can play it'
    left.push((
      <span key='transcode' className='transcode-badge' title={title}>{label}</span>
    ))
  }

  // A-B loop button: A, then B, then off
  if (state.playing.location === 'local') {
    const loop = state.playing.loop
    const loopState = loop.a === null ? 'off' : loop.b === null ? 'a' : 'on'
    const loopTitle = {
      off: 'A-B loop: set point A here (b)',
      a: `A-B loop: A at ${formatTime(loop.a, state.playing.duration)}. Set point B here (b)`,
      on: `Looping ${formatTime(loop.a, state.playing.duration)} to ${formatTime(loop.b, state.playing.duration)}. Clear (b)`
    }[loopState]
    left.push((
      <span
        key='ab-loop'
        className={'ab-loop ab-loop-' + loopState}
        onClick={dispatcher('toggleABLoop')}
        role='button'
        title={loopTitle}
        aria-label={loopTitle}
      >
        {loopState === 'a' ? 'A-' : 'A-B'}
      </span>
    ))
  }

  // Bookmark this moment
  const torrentSummary = state.getPlayingTorrentSummary()
  const nearBookmark = torrentSummary && Bookmarks.getBookmarks(torrentSummary, state.playing.fileIndex)
    .some((b) => Math.abs(b.time - state.playing.currentTime) < 1)
  left.push(
    <i
      key='bookmark'
      className={'icon bookmark' + (nearBookmark ? ' active' : '')}
      onClick={dispatcher('addBookmark')}
      role='button'
      title='Bookmark this moment (m)'
      aria-label='Bookmark this moment'
    >
      {nearBookmark ? 'bookmark' : 'bookmark_border'}
    </i>
  )

  // Playback rate
  if (state.playing.playbackRate !== 1) {
    left.push((
      <span key='rate' className='rate' title='Playback speed (< and > to change)'>
        {state.playing.playbackRate}x
      </span>
    ))
  }

  // Right: picture-in-picture, full screen, and a menu with everything else
  const right = []

  // While casting, its button stays out, to stop casting
  const castTypes = ['chromecast', 'airplay', 'dlna']
  const castNames = { chromecast: 'Chromecast', airplay: 'AirPlay', dlna: 'DLNA' }
  const castIcons = { chromecast: 'cast_connected', airplay: 'airplay', dlna: 'tv' }
  const castingTo = castTypes.find((castType) => state.playing.location.startsWith(castType))
  if (castingTo) {
    right.push((
      <i
        key='casting'
        className='icon device active'
        onClick={dispatcher('stopCasting')}
        role='button'
        title={'Stop casting to ' + castNames[castingTo]}
        aria-label={'Stop casting to ' + castNames[castingTo]}
      >
        {castIcons[castingTo]}
      </i>
    ))
  }

  // Pop the video out into a floating window, on top of other apps
  if (state.playing.type === 'video' && document.pictureInPictureEnabled) {
    const inPip = state.playing.isPip || state.playing.customPip
    right.push(
      <i
        key='pip'
        className={'icon pip' + (inPip ? ' active' : '')}
        onClick={dispatcher('togglePictureInPicture')}
        role='button'
        title={inPip ? 'Exit picture-in-picture (Shift+P)' : 'Picture-in-picture (Shift+P)'}
        aria-label={inPip ? 'Exit picture-in-picture' : 'Picture-in-picture'}
      >
        open_in_new
      </i>
    )
  }

  right.push(
    <i
      key='fullscreen'
      className='icon fullscreen'
      onClick={dispatcher('toggleFullScreen')}
      role='button'
      title={state.window.isFullScreen ? 'Exit full screen (f)' : 'Full screen (f)'}
      aria-label={state.window.isFullScreen ? 'Exit full screen' : 'Full screen'}
    >
      {state.window.isFullScreen ? 'fullscreen_exit' : 'fullscreen'}
    </i>,
    <i
      key='more'
      className={'icon more' + (state.playing.showMoreMenu ? ' active' : '')}
      onClick={dispatcher('toggleMoreMenu')}
      role='button'
      title='More'
      aria-label='More'
    >
      more_vert
    </i>
  )

  const emptyImage = new window.Image(0, 0)
  emptyImage.src = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs%3D'
  function handleDragStart (e) {
    if (e.dataTransfer) {
      const dt = e.dataTransfer
      // Prevent the cursor from changing, eg to a green + icon on Mac
      dt.effectAllowed = 'none'
      // Prevent ghost image
      dt.setDragImage(emptyImage, 0, 0)
    }
  }

  // Handles a scrub hover (preview another position in the video)
  function handleScrubPreview (e) {
    // Only show for videos
    if (!e.clientX || state.playing.type !== 'video') return
    dispatch('mediaMouseMoved')
    dispatch('preview', e.clientX)
  }

  function clearPreview () {
    if (state.playing.type !== 'video') return
    PreviewFrames.hide()
    dispatch('clearPreview')
  }

  // Handles a click or drag to scrub (jump to another position in the video)
  function handleScrub (e) {
    if (!e.clientX) return
    dispatch('mediaMouseMoved')
    const windowWidth = PipWindow.getDocument().body.clientWidth
    const fraction = e.clientX / windowWidth
    const position = fraction * state.playing.duration /* seconds */
    dispatch('skipTo', position)
  }

  // Handles volume muting and Unmuting
  function handleVolumeMute () {
    if (state.playing.volume === 0.0) {
      dispatch('setVolume', 1.0)
    } else {
      dispatch('setVolume', 0.0)
    }
  }

  // Handles volume slider scrub
  function handleVolumeScrub (e) {
    dispatch('setVolume', e.target.value)
  }

  return (
    <div
      key='controls' className='controls'
      onMouseEnter={dispatcher('mediaControlsMouseEnter')}
      onMouseLeave={dispatcher('mediaControlsMouseLeave')}
    >
      {renderPreview(state)}
      {playbackBar}
      <div className='controls-left'>{left}</div>
      <div className='controls-right'>{right}</div>
      {renderMoreMenu(state, { castTypes, castNames, castingTo, captionsActive: captionsClass === 'active' })}
      {renderCastOptions(state)}
      {renderSubtitleOptions(state)}
      {renderAudioTrackOptions(state)}
    </div>
  )
}

// The player's "more" menu: subtitles, audio track, mini player, casting
function renderMoreMenu (state, { castTypes, castNames, castingTo, captionsActive }) {
  if (!state.playing.showMoreMenu) return null
  const close = () => dispatch('toggleMoreMenu')
  const item = (key, icon, label, onClick, { disabled, title, active } = {}) => (
    <li
      key={key}
      className={(disabled ? 'disabled' : '') + (active ? ' active' : '')}
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        if (disabled) return
        close()
        onClick()
      }}
    >
      <i className='icon'>{icon}</i>
      {label}
    </li>
  )

  const items = []
  if (state.playing.type === 'video') {
    const hasSubtitles = state.playing.subtitles.tracks.length > 0
    items.push(item('subtitles', 'closed_caption',
      hasSubtitles ? 'Subtitles' : 'Add subtitles...',
      () => dispatch(hasSubtitles ? 'toggleSubtitlesMenu' : 'openSubtitles'),
      { active: captionsActive, title: hasSubtitles ? 'Choose subtitles' : 'Open a subtitles file' }))
    if (state.playing.audioTracks.tracks.length > 1) {
      items.push(item('audio-tracks', 'library_music', 'Audio track',
        () => dispatch('toggleAudioTracksMenu'), { title: 'Choose the audio track' }))
    }
  }
  items.push(item('mini-player', 'picture_in_picture', 'Mini player',
    () => dispatch('toggleMiniPlayer'), { title: 'Shrink into the mini player, and keep browsing (i)' }))

  // Casting: a device type is listed once one of its devices is found
  castTypes.forEach((castType) => {
    const player = state.devices[castType]
    if (!player || player.getDevices().length === 0 || castType === castingTo) return
    items.push(item('cast-' + castType, castType === 'dlna' ? 'tv' : castType === 'airplay' ? 'airplay' : 'cast',
      'Cast to ' + castNames[castType] + '...',
      () => dispatch('toggleCastMenu', castType),
      { disabled: !!castingTo, title: castingTo ? 'Already casting' : 'Play on a ' + castNames[castType] + ' device' }))
  })

  return [
    <div key='more-backdrop' className='more-menu-backdrop' onClick={close} />,
    <ul key='more-menu' className='options-list more-menu'>{items}</ul>
  ]
}

// Custom picture-in-picture: a bar along the top, on hover
function renderPipTopBar (state) {
  const fileSummary = state.getPlayingFileSummary()
  const name = (fileSummary && fileSummary.name) || state.playing.fileName || ''
  return (
    <div key='pip-top' className='pip-top'>
      <span className='pip-title ellipsis' title={name}>{name}</span>
      <i
        className='icon pip-back'
        title='Back to WebTorrent (Esc)'
        role='button'
        aria-label='Back to WebTorrent'
        onClick={dispatcher('exitCustomPip', true)}
      >
        open_in_browser
      </i>
      <i
        className='icon pip-close'
        title='Close'
        role='button'
        aria-label='Close player'
        onClick={dispatcher('stopPlayback')}
      >
        close
      </i>
    </div>
  )
}

// Mini player controls: click to expand, play/pause, picture-in-picture, close
function renderMiniControls (state) {
  const playing = state.playing
  const fileSummary = state.getPlayingFileSummary()
  const name = (fileSummary && fileSummary.name) || playing.fileName || ''
  const progress = playing.duration > 0 ? Math.min(100, 100 * playing.currentTime / playing.duration) : 0
  const canPip = playing.type === 'video' && document.pictureInPictureEnabled

  // Audio has no picture: show the torrent's poster instead
  const style = playing.type === 'audio'
    ? { backgroundImage: cssBackgroundImagePoster(state) }
    : undefined

  return (
    <div key='mini-controls' className='mini-controls' style={style}>
      <div
        className='mini-click-area'
        title='Back to player (i)'
        onClick={dispatcher('expandMiniPlayer')}
        onDoubleClick={stopPropagation}
      />
      {playing.isPip
        ? (
          <div className='mini-pip-message'>
            <i className='icon'>open_in_new</i>
            <div>Playing in picture-in-picture</div>
          </div>
          )
        : null}
      <div className='mini-top'>
        <i
          className='icon mini-expand'
          title='Back to player (i)'
          role='button'
          aria-label='Back to player'
          onClick={dispatcher('expandMiniPlayer')}
        >
          zoom_out_map
        </i>
        <i
          className='icon mini-close'
          title='Close'
          role='button'
          aria-label='Close player'
          onClick={dispatcher('stopPlayback')}
        >
          close
        </i>
      </div>
      <div className='mini-center'>
        <i
          className={'icon mini-prev' + (Playlist.hasPrevious(state) ? '' : ' disabled')}
          role='button'
          title='Previous track (p)'
          aria-label='Previous track'
          onClick={dispatcher('previousTrack')}
        >
          skip_previous
        </i>
        <i
          className='icon mini-play-pause'
          role='button'
          title={(playing.isPaused ? 'Play' : 'Pause') + ' (Space)'}
          aria-label={playing.isPaused ? 'Play' : 'Pause'}
          onClick={dispatcher('playPause')}
        >
          {playing.isPaused ? 'play_arrow' : 'pause'}
        </i>
        <i
          className={'icon mini-next' + (Playlist.hasNext(state) ? '' : ' disabled')}
          role='button'
          title='Next track (n)'
          aria-label='Next track'
          onClick={dispatcher('nextTrack')}
        >
          skip_next
        </i>
      </div>
      <div className='mini-bottom'>
        <span className='mini-title ellipsis' title={name}>{name}</span>
        <span className='mini-time'>
          {formatTime(playing.currentTime, playing.duration)} / {formatTime(playing.duration, playing.duration)}
        </span>
        {canPip
          ? (
            <i
              className={'icon mini-pip' + (playing.isPip ? ' active' : '')}
              title={playing.isPip ? 'Exit picture-in-picture (Shift+P)' : 'Picture-in-picture (Shift+P)'}
              role='button'
              aria-label='Picture-in-picture'
              onClick={dispatcher('togglePictureInPicture')}
            >
              open_in_new
            </i>
            )
          : null}
      </div>
      <div className='mini-progress'>
        <div className='mini-progress-fill' style={{ width: progress + '%' }} />
      </div>
    </div>
  )
}

function stopPropagation (e) {
  e.stopPropagation()
}

function renderPreview (state) {
  const { previewXCoord = null } = state.playing

  // Calculate time from x-coord as fraction of track width
  const windowWidth = PipWindow.getDocument().body.clientWidth
  const fraction = previewXCoord / windowWidth
  const time = fraction * state.playing.duration /* seconds */

  const height = 70
  let width = 0
  // Streams converted by FFmpeg can't be seeked for thumbnails: time only
  const thumbnails = !state.playing.transcode

  // The hidden <video> decodes frames; the canvas shows cached thumbnails
  const previewEl = thumbnails && PipWindow.getDocument().querySelector('video#preview')
  if (previewEl !== null && previewXCoord !== null) {
    PreviewFrames.show(previewEl, time)

    // Auto adjust width to maintain video aspect ratio
    width = Math.floor((previewEl.videoWidth / previewEl.videoHeight) * height)
  }

  // Center preview window on mouse cursor,
  // while avoiding falling off the left or right edges
  const xPos = Math.min(Math.max(previewXCoord - (width / 2), 5), windowWidth - width - 5)

  return (
    <div
      key='preview' style={{
        position: 'absolute',
        bottom: 50,
        left: xPos,
        display: previewXCoord == null && 'none' // Hide preview when XCoord unset
      }}
    >
      {thumbnails
        ? (
          <div style={{ width, height, backgroundColor: 'black' }}>
            <canvas
              id='preview-canvas'
              style={{ width, height, display: 'block', border: '1px solid lightgrey', borderRadius: 2 }}
            />
            <video
              src={Playlist.getCurrentLocalURL(state)}
              id='preview'
              muted
              preload='metadata'
              // Kept rendered (not display: none) so the browser still decodes frames
              style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
            />
          </div>
          )
        : null}
      <p
        style={{
          textAlign: 'center', margin: 5, textShadow: '0 0 2px rgba(0,0,0,.5)', color: '#eee'
        }}
      >
        {formatTime(time, state.playing.duration)}
      </p>
    </div>
  )
}

// Renders the loading bar. Shows which parts of the torrent are loaded, which
// can be 'spongey' / non-contiguous
// Bookmarks of the playing file, as clickable marks on the progress bar
function renderBookmarkTicks (state) {
  const torrentSummary = state.getPlayingTorrentSummary()
  const duration = state.playing.duration
  if (!torrentSummary || !(duration > 0)) return null
  return Bookmarks.getBookmarks(torrentSummary, state.playing.fileIndex).map((b) => (
    <div
      key={'bookmark-' + b.id}
      className='bookmark-tick'
      style={{ left: (100 * b.time / duration) + '%' }}
      title={'Bookmark at ' + formatTime(b.time, duration)}
      onClick={dispatcher('skipTo', b.time)}
    />
  ))
}

// Highlights the A-B loop on the progress bar (or just point A, until B is set)
function renderABLoopRange (state) {
  const { a, b } = state.playing.loop
  const duration = state.playing.duration
  if (a === null || !(duration > 0)) return null
  const left = 100 * a / duration
  const width = b === null ? 0 : 100 * (b - a) / duration
  return (
    <div
      key='ab-loop-range'
      className={'ab-loop-range' + (b === null ? ' only-a' : '')}
      style={{ left: left + '%', width: width + '%' }}
    />
  )
}

function renderLoadingBar (state) {
  if (config.IS_TEST) return // Don't integration test the loading bar. Screenshots won't match.

  // Played from disk (the torrent isn't running, so has no progress): the
  // file server only serves complete files, so it's all there
  if (state.server && state.server.fromDisk) {
    return (
      <div key='loading-bar' className='loading-bar'>
        <div className='loading-bar-part' style={{ left: 0, width: '100%' }} />
      </div>
    )
  }

  const torrentSummary = state.getPlayingTorrentSummary()
  if (!torrentSummary.progress) {
    return null
  }

  // Find all contiguous parts of the torrent which are loaded
  const prog = torrentSummary.progress
  const fileProg = prog.files[state.playing.fileIndex]

  if (!fileProg) return null

  const parts = []
  let lastPiecePresent = false
  for (let i = fileProg.startPiece; i <= fileProg.endPiece; i++) {
    const partPresent = BitField.prototype.get.call(prog.bitfield, i)
    if (partPresent && !lastPiecePresent) {
      parts.push({ start: i - fileProg.startPiece, count: 1 })
    } else if (partPresent) {
      parts[parts.length - 1].count++
    }
    lastPiecePresent = partPresent
  }

  // Output some bars to show which parts of the file are loaded
  const loadingBarElems = parts.map((part, i) => {
    const style = {
      left: (100 * part.start / fileProg.numPieces) + '%',
      width: (100 * part.count / fileProg.numPieces) + '%'
    }

    return (<div key={i} className='loading-bar-part' style={style} />)
  })

  return (<div key='loading-bar' className='loading-bar'>{loadingBarElems}</div>)
}

// Returns the CSS background-image string for a poster image + dark vignette
function cssBackgroundImagePoster (state) {
  const torrentSummary = state.getPlayingTorrentSummary()
  const posterPath = TorrentSummary.getPosterPath(torrentSummary)
  if (!posterPath) return ''
  return cssBackgroundImageDarkGradient() + `, url('${posterPath}')`
}

function cssBackgroundImageDarkGradient () {
  return 'radial-gradient(circle at center, ' +
    'rgba(0,0,0,0.4) 0%, rgba(0,0,0,1) 100%)'
}

function formatTime (time, total) {
  if (typeof time !== 'number' || Number.isNaN(time)) {
    return '0:00'
  }

  const totalHours = Math.floor(total / 3600)
  const totalMinutes = Math.floor(total / 60)
  const hours = Math.floor(time / 3600)
  let minutes = Math.floor(time % 3600 / 60)
  if (totalMinutes > 9 && minutes < 10) {
    minutes = '0' + minutes
  }
  const seconds = `0${Math.floor(time % 60)}`.slice(-2)

  return (totalHours > 0 ? hours + ':' : '') + minutes + ':' + seconds
}

// Subtitles for a stream converted by FFmpeg, which starts `offset` seconds
// into the file: shift the cues to match. `buffer` is a data: URL of WebVTT
const shiftedSubtitles = new Map()
function shiftSubtitles (buffer, offset) {
  if (!offset || !buffer || !buffer.startsWith('data:text/vtt;base64,')) return buffer
  const key = offset + ':' + buffer
  if (!shiftedSubtitles.has(key)) {
    if (shiftedSubtitles.size > 10) shiftedSubtitles.clear()
    const text = Buffer.from(buffer.slice(buffer.indexOf(',') + 1), 'base64').toString('utf8')
    const shift = (time) => {
      const parts = time.split(':').map(Number)
      const seconds = Math.max(0, parts.reduce((total, part) => total * 60 + part, 0) - offset)
      const pad = (n, width) => String(n).padStart(width, '0')
      return pad(Math.floor(seconds / 3600), 2) + ':' + pad(Math.floor(seconds / 60) % 60, 2) + ':' +
        pad(Math.floor(seconds % 60), 2) + '.' + pad(Math.round((seconds % 1) * 1000) % 1000, 3)
    }
    const shifted = text.replace(/((?:\d+:)?\d{2}:\d{2}\.\d{3}) --> ((?:\d+:)?\d{2}:\d{2}\.\d{3})/g,
      (match, from, to) => shift(from) + ' --> ' + shift(to))
    shiftedSubtitles.set(key, 'data:text/vtt;base64,' + Buffer.from(shifted, 'utf8').toString('base64'))
  }
  return shiftedSubtitles.get(key)
}
