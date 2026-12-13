const React = require('react')
const PropTypes = require('prop-types')

const colors = require('material-ui/styles/colors')
const Checkbox = require('material-ui/Checkbox').default
const RaisedButton = require('material-ui/RaisedButton').default
const TextField = require('material-ui/TextField').default
const { RadioButton, RadioButtonGroup } = require('material-ui/RadioButton')
const Heading = require('../components/heading')
const PathSelector = require('../components/path-selector')

const { dispatch } = require('../lib/dispatcher')
const config = require('../../config')
const FileTags = require('../lib/file-tags')
const FFmpeg = require('../lib/ffmpeg')
const MpvPlayer = require('../lib/mpv-player')

class PreferencesPage extends React.Component {
  constructor (props) {
    super(props)

    this.handleDownloadPathChange =
      this.handleDownloadPathChange.bind(this)

    this.handleOpenExternalPlayerChange =
      this.handleOpenExternalPlayerChange.bind(this)

    this.handleExternalPlayerPathChange =
      this.handleExternalPlayerPathChange.bind(this)

    this.handleStartupChange =
      this.handleStartupChange.bind(this)

    this.handleSoundNotificationsChange =
      this.handleSoundNotificationsChange.bind(this)

    this.handleSetGlobalTrackers =
      this.handleSetGlobalTrackers.bind(this)

    const globalTrackers = this.props.state.getGlobalTrackers().join('\n')

    this.state = {
      globalTrackers
    }
  }

  downloadPathSelector () {
    return (
      <Preference>
        <PathSelector
          dialog={{
            title: 'Select download directory',
            properties: ['openDirectory']
          }}
          onChange={this.handleDownloadPathChange}
          title='Download location'
          value={this.props.state.saved.prefs.downloadPath}
        />
      </Preference>
    )
  }

  handleDownloadPathChange (filePath) {
    dispatch('updatePreferences', 'downloadPath', filePath)
  }

  openExternalPlayerCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={!this.props.state.saved.prefs.openExternalPlayer}
          label='Play torrent media files using WebTorrent'
          onCheck={this.handleOpenExternalPlayerChange}
        />
      </Preference>
    )
  }

  handleOpenExternalPlayerChange (e, isChecked) {
    dispatch('updatePreferences', 'openExternalPlayer', !isChecked)
  }

  ffmpegDecodeCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.ffmpegDecode !== false}
          label='Decode unsupported video with FFmpeg, without converting it (experimental)'
          onCheck={this.handleFFmpegDecodeChange}
        />
        <p>
          For video WebTorrent can't play by itself (XviD, MPEG-2, WMV, 10-bit H.264...), FFmpeg
          only decodes it and WebTorrent shows the frames, which is lighter than converting it.
          Uncheck to convert it as it plays instead.
        </p>
      </Preference>
    )
  }

  handleFFmpegDecodeChange (e, isChecked) {
    dispatch('updatePreferences', 'ffmpegDecode', isChecked)
  }

  // Only where it can work: see main/mpv.js
  mpvCheckbox () {
    const prefs = this.props.state.saved.prefs
    const status = MpvPlayer.getStatus(prefs)
    if (!status.supported) return null
    let note = null
    if (prefs.mpv && !status.path) {
      note = `Choose libmpv-2.dll below, or put it at ${status.defaultPath}. Until then, FFmpeg is used.`
    } else if (prefs.mpv && !status.ready) {
      note = 'Restart WebTorrent to start using mpv.'
    }
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={!!prefs.mpv}
          label='Play unsupported video with mpv (experimental)'
          onCheck={(e, isChecked) => dispatch('updatePreferences', 'mpv', isChecked)}
        />
        <p>
          For video WebTorrent can't play by itself: full quality (4K, 10-bit), surround sound, fast
          seeking, and the subtitles inside the file. FFmpeg is still used if mpv can't play it.
        </p>
        {note ? <p><strong>{note}</strong></p> : null}
        {prefs.mpv
          ? (
            <PathSelector
              dialog={{
                title: 'Select libmpv-2.dll',
                properties: ['openFile'],
                filters: [{ name: 'libmpv', extensions: ['dll'] }]
              }}
              onChange={(filePath) => dispatch('updatePreferences', 'mpvPath', filePath || null)}
              title='libmpv'
              value={prefs.mpvPath || status.path || ''}
            />
            )
          : null}
      </Preference>
    )
  }

  highestPlaybackPriorityCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.highestPlaybackPriority}
          label='Highest Playback Priority'
          onCheck={this.handleHighestPlaybackPriorityChange}
        />
        <p>Pauses all active torrents to allow playback to use all of the available bandwidth.</p>
      </Preference>
    )
  }

  handleHighestPlaybackPriorityChange (e, isChecked) {
    dispatch('updatePreferences', 'highestPlaybackPriority', isChecked)
  }

  miniPlayerCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.miniPlayer !== false}
          label='Keep Playing in a Mini Player'
          onCheck={this.handleMiniPlayerChange}
        />
        <p>When you leave a video, it keeps playing in a small player in the corner while you browse. Press I to switch between the mini player and the full player.</p>
      </Preference>
    )
  }

  handleMiniPlayerChange (e, isChecked) {
    dispatch('updatePreferences', 'miniPlayer', isChecked)
  }

  pipModeSelector () {
    const radioStyle = { display: 'inline-block', width: 'auto', marginRight: 24 }
    return (
      <Preference>
        <p>
          Picture-in-picture (Shift+P): WebTorrent's own window, with all the player's controls
          (volume, seeking with previews, bookmarks...), or Chromium's built-in one, with basic controls.
        </p>
        <RadioButtonGroup
          name='pipMode'
          className='control pip-mode'
          valueSelected={this.props.state.saved.prefs.pipMode === 'native' ? 'native' : 'custom'}
          onChange={(e, value) => dispatch('updatePreferences', 'pipMode', value)}
        >
          <RadioButton value='custom' label='Full controls' style={radioStyle} />
          <RadioButton value='native' label='Built-in' style={radioStyle} />
        </RadioButtonGroup>
      </Preference>
    )
  }

  keepWindowSizeCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={!!this.props.state.saved.prefs.keepWindowSize}
          label='Keep Window Size When Playing'
          onCheck={this.handleKeepWindowSizeChange}
        />
        <p>Don't resize the window to fit the video.</p>
      </Preference>
    )
  }

  handleKeepWindowSizeChange (e, isChecked) {
    dispatch('updatePreferences', 'keepWindowSize', isChecked)
  }

  externalPlayerPathSelector () {
    const playerPath = this.props.state.saved.prefs.externalPlayerPath
    const playerName = this.props.state.getExternalPlayerName()

    const description = this.props.state.saved.prefs.openExternalPlayer
      ? `Torrent media files will always play in ${playerName}.`
      : `Torrent media files will play in ${playerName} if WebTorrent cannot play them.`

    return (
      <Preference>
        <p>{description}</p>
        <PathSelector
          dialog={{
            title: 'Select media player app',
            properties: ['openFile']
          }}
          onChange={this.handleExternalPlayerPathChange}
          title='External player'
          value={playerPath}
        />
      </Preference>
    )
  }

  handleExternalPlayerPathChange (filePath) {
    dispatch('updatePreferences', 'externalPlayerPath', filePath)
  }

  ffmpegPathSelector () {
    const prefPath = this.props.state.saved.prefs.ffmpegPath
    const found = FFmpeg.find(prefPath)
    const download = FFmpeg.canDownload()
    let description
    if (found && found.source === 'preferences') {
      description = 'WebTorrent uses this FFmpeg to play formats it can\'t play by itself (AVI, WMV, ' +
        'MKV with AC-3/DTS audio...).'
    } else if (found) {
      const how = found.source === 'downloaded' ? 'downloaded' : 'found'
      description = 'Formats WebTorrent can\'t play by itself (AVI, WMV, MKV with AC-3/DTS audio...) ' +
        `play through FFmpeg, ${how} at ${found.path}. Choose another one here.`
    } else {
      const fallback = download
        ? `: WebTorrent will offer to download it (${download.sizeMB} MB) when a file needs it, or choose one here.`
        : '. Choose one here.'
      description = 'Formats WebTorrent can\'t play by itself (AVI, WMV, MKV with AC-3/DTS audio...) can ' +
        'play through FFmpeg. None was found' + fallback
    }
    return (
      <Preference>
        <p>{description}</p>
        <PathSelector
          dialog={{
            title: 'Select ffmpeg',
            properties: ['openFile']
          }}
          onChange={this.handleFFmpegPathChange}
          title='FFmpeg'
          value={prefPath || ''}
        />
      </Preference>
    )
  }

  handleFFmpegPathChange (filePath) {
    dispatch('updatePreferences', 'ffmpegPath', filePath || null)
  }

  autoAddTorrentsCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.autoAddTorrents}
          label='Watch for new .torrent files and add them immediately'
          onCheck={(e, value) => { this.handleAutoAddTorrentsChange(e, value) }}
        />
      </Preference>
    )
  }

  handleAutoAddTorrentsChange (e, isChecked) {
    const torrentsFolderPath = this.props.state.saved.prefs.torrentsFolderPath
    if (isChecked && !torrentsFolderPath) {
      alert('Select a torrents folder first.') // eslint-disable-line
      e.preventDefault()
      return
    }

    dispatch('updatePreferences', 'autoAddTorrents', isChecked)

    if (isChecked) {
      dispatch('startFolderWatcher')
      return
    }

    dispatch('stopFolderWatcher')
  }

  torrentsFolderPathSelector () {
    const torrentsFolderPath = this.props.state.saved.prefs.torrentsFolderPath

    return (
      <Preference>
        <PathSelector
          dialog={{
            title: 'Select folder to watch for new torrents',
            properties: ['openDirectory']
          }}
          onChange={this.handleTorrentsFolderPathChange}
          title='Folder to watch'
          value={torrentsFolderPath}
        />
      </Preference>
    )
  }

  handleTorrentsFolderPathChange (filePath) {
    dispatch('updatePreferences', 'torrentsFolderPath', filePath)
  }

  setDefaultAppButton () {
    const isFileHandler = this.props.state.saved.prefs.isFileHandler
    if (isFileHandler) {
      return (
        <Preference>
          <p>WebTorrent is your default torrent app. Hooray!</p>
        </Preference>
      )
    }
    return (
      <Preference>
        <p>WebTorrent is not currently the default torrent app.</p>
        <RaisedButton
          className='control'
          onClick={this.handleSetDefaultApp}
          label='Make WebTorrent the default'
        />
      </Preference>
    )
  }

  handleStartupChange (e, isChecked) {
    dispatch('updatePreferences', 'startup', isChecked)
  }

  setStartupCheckbox () {
    if (config.IS_PORTABLE) {
      return
    }

    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.startup}
          label='Open WebTorrent on startup'
          onCheck={this.handleStartupChange}
        />
      </Preference>
    )
  }

  soundNotificationsCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.soundNotifications}
          label='Enable sounds'
          onCheck={this.handleSoundNotificationsChange}
        />
      </Preference>
    )
  }

  handleSoundNotificationsChange (e, isChecked) {
    dispatch('updatePreferences', 'soundNotifications', isChecked)
  }

  confirmRemoveTorrentCheckbox () {
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={this.props.state.saved.prefs.confirmRemoveTorrent !== false}
          label='Ask Before Removing a Torrent'
          onCheck={this.handleConfirmRemoveTorrentChange}
        />
        <p>Removing a torrent and deleting its downloaded data always asks first.</p>
      </Preference>
    )
  }

  handleConfirmRemoveTorrentChange (e, isChecked) {
    dispatch('updatePreferences', 'confirmRemoveTorrent', isChecked)
  }

  handleSetDefaultApp () {
    dispatch('updatePreferences', 'isFileHandler', true)
  }

  torrentBackgroundSelector () {
    return (
      <Preference>
        <p>Background image of each torrent in the list</p>
        <RadioButtonGroup
          name='torrentBackground'
          className='control torrent-background-mode'
          valueSelected={this.props.state.saved.prefs.torrentBackground || 'show'}
          onChange={(e, value) => dispatch('updatePreferences', 'torrentBackground', value)}
        >
          <RadioButton value='show' label='Show' style={{ display: 'inline-block', width: 'auto', marginRight: 24 }} />
          <RadioButton value='blur' label='Blur' style={{ display: 'inline-block', width: 'auto', marginRight: 24 }} />
          <RadioButton value='hide' label='Hide' style={{ display: 'inline-block', width: 'auto' }} />
        </RadioButtonGroup>
      </Preference>
    )
  }

  // Preferences > Transfers: a number of KB/s, GB or percent ('' = none)
  numberField (property, { label, unit, disabled, width = 90, step = 'any' }) {
    const value = this.props.state.saved.prefs[property]
    return (
      <span className={'transfer-field' + (disabled ? ' disabled' : '')}>
        <TextField
          id={'pref-' + property}
          className='control'
          type='number'
          min={0}
          step={step}
          style={{ width }}
          disabled={!!disabled}
          floatingLabelText={label}
          value={value == null ? '' : value}
          onChange={(e, text) => {
            const n = Number(text)
            dispatch('updatePreferences', property, text === '' || !Number.isFinite(n) || n <= 0 ? null : n)
          }}
        />
        {unit ? <span className='unit'>{unit}</span> : null}
      </span>
    )
  }

  speedLimitFields () {
    return (
      <Preference>
        <p>Speed limits, for all torrents together. Leave empty (or 0) for no limit.</p>
        {this.numberField('downloadLimitKB', { label: 'Download', unit: 'KB/s', step: 1 })}
        {this.numberField('uploadLimitKB', { label: 'Upload', unit: 'KB/s', step: 1 })}
      </Preference>
    )
  }

  stopSeedingSelector () {
    const prefs = this.props.state.saved.prefs
    const mode = prefs.stopSeeding || 'never'
    const radioStyle = { marginBottom: 6 }
    return (
      <Preference>
        <p>Stop seeding a torrent once it's downloaded:</p>
        <RadioButtonGroup
          name='stopSeeding'
          className='control stop-seeding'
          valueSelected={mode}
          onChange={(e, value) => dispatch('updatePreferences', 'stopSeeding', value)}
        >
          <RadioButton value='never' label='Never (keep seeding)' style={radioStyle} />
          <RadioButton value='whenDone' label='As soon as the download completes' style={radioStyle} />
          <RadioButton value='afterUpload' label='After uploading...' style={radioStyle} />
        </RadioButtonGroup>
        <div className='stop-seeding-limits'>
          {this.numberField('stopSeedingRatio', { label: 'Percent', unit: '% of its size', disabled: mode !== 'afterUpload' })}
          <span className='or'>or</span>
          {this.numberField('stopSeedingSizeGB', { label: 'Amount', unit: 'GB', disabled: mode !== 'afterUpload' })}
        </div>
        <p>
          With both, whichever comes first (eg. 200% means twice the torrent's size). A torrent
          you turn back on yourself after it stopped keeps seeding.
        </p>
      </Preference>
    )
  }

  recentTagsCountField () {
    const count = this.props.state.saved.prefs.recentTagsCount
    return (
      <Preference>
        <p>Recently used tags to show in the "+ Tags" dropdown and as suggestions</p>
        <TextField
          className='control recent-tags-count'
          id='recent-tags-count'
          type='number'
          min={0}
          max={50}
          style={{ width: 80 }}
          value={count == null ? 5 : count}
          onChange={this.handleRecentTagsCountChange}
        />
      </Preference>
    )
  }

  handleRecentTagsCountChange (e, value) {
    const count = Math.max(0, Math.min(50, Math.floor(Number(value))))
    if (Number.isFinite(count)) dispatch('updatePreferences', 'recentTagsCount', count)
  }

  writeFileTagsCheckbox () {
    const installed = FileTags.isFileMetaInstalled()
    return (
      <Preference>
        <Checkbox
          className='control'
          checked={installed && this.props.state.saved.prefs.writeFileTags !== false}
          disabled={!installed}
          label='Write Tags to Files with File Meta'
          onCheck={this.handleWriteFileTagsChange}
        />
        <p>
          {installed
            ? 'Tags also show in Windows Explorer for the .torrent file, and for other file types that ' +
              'Windows has no tag support for. The first time a new file type is tagged, Windows asks ' +
              'for permission to set File Meta up for it. Videos (.mp4, .mkv...) are only tagged in ' +
              'WebTorrent: Windows would write the tags into the video itself, which would break seeding.'
            : 'Install File Meta (github.com/Dijji/FileMeta) to also see tags in Windows Explorer.'}
        </p>
      </Preference>
    )
  }

  handleWriteFileTagsChange (e, isChecked) {
    dispatch('updatePreferences', 'writeFileTags', isChecked)
  }

  setGlobalTrackers () {
    // Align the text fields
    const textFieldStyle = { width: '100%' }
    const textareaStyle = { margin: 0 }

    return (
      <Preference>
        <TextField
          className='torrent-trackers control'
          style={textFieldStyle}
          textareaStyle={textareaStyle}
          multiLine
          rows={2}
          rowsMax={10}
          value={this.state.globalTrackers}
          onChange={this.handleSetGlobalTrackers}
        />
      </Preference>
    )
  }

  handleSetGlobalTrackers (e, globalTrackers) {
    this.setState({ globalTrackers })

    const announceList = globalTrackers
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '')

    dispatch('updatePreferences', 'globalTrackers', announceList)
    dispatch('updateGlobalTrackers', announceList)
  }

  render () {
    const style = {
      color: colors.grey400,
      marginLeft: 25,
      marginRight: 25
    }
    return (
      <div style={style}>
        <PreferencesSection title='Folders'>
          {this.downloadPathSelector()}
          {this.autoAddTorrentsCheckbox()}
          {this.torrentsFolderPathSelector()}
        </PreferencesSection>
        <PreferencesSection title='Playback'>
          {this.openExternalPlayerCheckbox()}
          {this.externalPlayerPathSelector()}
          {this.ffmpegPathSelector()}
          {this.ffmpegDecodeCheckbox()}
          {this.mpvCheckbox()}
          {this.highestPlaybackPriorityCheckbox()}
          {this.miniPlayerCheckbox()}
          {this.keepWindowSizeCheckbox()}
          {this.pipModeSelector()}
        </PreferencesSection>
        <PreferencesSection title='Default torrent app'>
          {this.setDefaultAppButton()}
        </PreferencesSection>
        <PreferencesSection title='General'>
          {this.setStartupCheckbox()}
          {this.soundNotificationsCheckbox()}
          {this.confirmRemoveTorrentCheckbox()}
          {this.torrentBackgroundSelector()}
        </PreferencesSection>
        <PreferencesSection title='Transfers'>
          {this.speedLimitFields()}
          {this.stopSeedingSelector()}
        </PreferencesSection>
        <PreferencesSection title='Tags'>
          {this.recentTagsCountField()}
          {process.platform === 'win32' ? this.writeFileTagsCheckbox() : null}
        </PreferencesSection>
        <PreferencesSection title='Trackers'>
          {this.setGlobalTrackers()}
        </PreferencesSection>
      </div>
    )
  }
}

class PreferencesSection extends React.Component {
  static get propTypes () {
    return {
      title: PropTypes.string
    }
  }

  render () {
    const style = {
      marginBottom: 25,
      marginTop: 25
    }
    return (
      <div style={style}>
        <Heading level={2}>{this.props.title}</Heading>
        {this.props.children}
      </div>
    )
  }
}

class Preference extends React.Component {
  render () {
    const style = { marginBottom: 10 }
    return (<div style={style}>{this.props.children}</div>)
  }
}

module.exports = PreferencesPage
