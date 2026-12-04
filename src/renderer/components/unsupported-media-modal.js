const React = require('react')
const { shell } = require('electron')
const FlatButton = require('material-ui/FlatButton').default
const RaisedButton = require('material-ui/RaisedButton').default
const LinearProgress = require('material-ui/LinearProgress').default

const { dispatcher } = require('../lib/dispatcher')

module.exports = class UnsupportedMediaModal extends React.Component {
  render () {
    const state = this.props.state
    const modal = state.modal
    const err = modal.error
    const message = (err && err.getMessage)
      ? err.getMessage()
      : err
    const onAction = modal.externalPlayerInstalled
      ? dispatcher('openExternalPlayer')
      : () => this.onInstall()
    const actionText = modal.externalPlayerInstalled
      ? 'PLAY IN ' + state.getExternalPlayerName().toUpperCase()
      : 'INSTALL VLC'
    const errorMessage = modal.externalPlayerNotFound
      ? 'Couldn\'t run external player. Please make sure it\'s installed.'
      : ''

    // No FFmpeg yet: offer to download it, to play the file here
    const download = modal.ffmpegDownload
    const canDownload = modal.ffmpegDownloadSizeMB != null
    const downloading = download && download.error == null

    return (
      <div>
        <p><strong>Sorry, we can't play that file.</strong></p>
        <p>{message}</p>
        {modal.ffmpegError ? <p className='error-text'>FFmpeg: {modal.ffmpegError}</p> : null}
        {canDownload && !download
          ? (
            <p>
              WebTorrent can play it with FFmpeg, which converts it as it plays.
              It isn't installed: download it ({modal.ffmpegDownloadSizeMB} MB)?
            </p>
            )
          : null}
        {downloading
          ? (
            <div>
              <p>Downloading FFmpeg... {Math.round(100 * download.progress)}%</p>
              <LinearProgress mode='determinate' value={100 * download.progress} />
            </div>
            )
          : null}
        {download && download.error != null
          ? <p className='error-text'>Couldn't download FFmpeg: {download.error}</p>
          : null}
        <div className='float-right'>
          <FlatButton
            className='control cancel'
            style={{ marginRight: 10, color: 'black' }}
            label='CANCEL'
            onClick={dispatcher('backToList')}
          />
          {canDownload
            ? (
              <RaisedButton
                className='control download-ffmpeg'
                style={{ marginRight: 10 }}
                primary
                disabled={!!downloading}
                label={download && download.error != null ? 'TRY AGAIN' : 'DOWNLOAD FFMPEG'}
                onClick={dispatcher('downloadFFmpeg')}
                autoFocus
              />
              )
            : null}
          <RaisedButton
            className='control ok'
            primary={!canDownload}
            disabled={!!downloading}
            label={actionText}
            onClick={onAction}
            autoFocus={!canDownload}
          />
        </div>
        <p className='error-text'>{errorMessage}</p>
      </div>
    )
  }

  onInstall () {
    shell.openExternal('https://www.videolan.org/vlc/')

    // TODO: dcposch send a dispatch rather than modifying state directly
    const state = this.props.state
    state.modal.externalPlayerInstalled = true // Assume they'll install it successfully
  }
}
