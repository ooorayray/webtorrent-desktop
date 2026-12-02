const React = require('react')
const Checkbox = require('material-ui/Checkbox').default

const ModalOKCancel = require('./modal-ok-cancel')
const { dispatch, dispatcher } = require('../lib/dispatcher')

module.exports = class RemoveTorrentModal extends React.Component {
  constructor (props) {
    super(props)
    this.state = { dontAskAgain: false }
    this.handleRemove = this.handleRemove.bind(this)
    this.handleDontAskAgain = (e, isChecked) => this.setState({ dontAskAgain: isChecked })
  }

  render () {
    const state = this.props.state
    const message = state.modal.deleteData
      ? 'Are you sure you want to remove this torrent from the list and delete the data file?'
      : 'Are you sure you want to remove this torrent from the list?'
    const buttonText = state.modal.deleteData ? 'REMOVE DATA' : 'REMOVE'

    // Deleting downloaded data can't be undone, so that always asks
    const dontAskAgain = state.modal.deleteData
      ? null
      : (
        <Checkbox
          className='control dont-ask-again'
          checked={this.state.dontAskAgain}
          label='Do not ask this again'
          onCheck={this.handleDontAskAgain}
          style={{ width: 'auto', float: 'left', marginTop: 8 }}
          labelStyle={{ color: '#222', fontWeight: 'normal' }}
          iconStyle={{ fill: '#222' }}
        />
        )

    return (
      <div>
        <p><strong>{message}</strong></p>
        {dontAskAgain}
        <ModalOKCancel
          cancelText='CANCEL'
          onCancel={dispatcher('exitModal')}
          okText={buttonText}
          onOK={this.handleRemove}
        />
      </div>
    )
  }

  handleRemove () {
    const state = this.props.state
    if (this.state.dontAskAgain && !state.modal.deleteData) {
      dispatch('updatePreferences', 'confirmRemoveTorrent', false)
    }
    dispatch('deleteTorrent', state.modal.infoHash, state.modal.deleteData)
    dispatch('exitModal')
  }
}
