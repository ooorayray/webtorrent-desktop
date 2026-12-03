const React = require('react')

const { dispatch } = require('../lib/dispatcher')

// A tag applied to a torrent. Click it to search for it, the pencil to rename
// it (on every torrent that has it), x to remove it from this torrent.
module.exports = class TagChip extends React.Component {
  constructor (props) {
    super(props)
    this.state = { editing: false, value: '' }
    this.inputRef = React.createRef()
    this.handleKeyDown = this.handleKeyDown.bind(this)
    this.handleCommit = this.handleCommit.bind(this)
  }

  componentDidUpdate (prevProps, prevState) {
    if (this.state.editing && !prevState.editing && this.inputRef.current) {
      this.inputRef.current.focus()
      this.inputRef.current.select()
    }
  }

  startEditing (e) {
    e.stopPropagation()
    this.setState({ editing: true, value: this.props.tag })
  }

  handleCommit () {
    if (!this.state.editing) return
    const value = this.state.value
    this.setState({ editing: false })
    if (value.trim() && value.trim() !== this.props.tag) dispatch('renameTag', this.props.tag, value)
  }

  handleKeyDown (e) {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      this.handleCommit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      this.setState({ editing: false })
    }
  }

  render () {
    const { tag, infoHash } = this.props
    if (this.state.editing) {
      return (
        <input
          ref={this.inputRef}
          className='tag tag-rename'
          type='text'
          aria-label='Rename tag'
          spellCheck={false}
          size={Math.max(4, this.state.value.length + 1)}
          value={this.state.value}
          onChange={(e) => this.setState({ value: e.target.value })}
          onKeyDown={this.handleKeyDown}
          onBlur={this.handleCommit}
          onClick={(e) => e.stopPropagation()}
        />
      )
    }
    return (
      <span
        className='tag'
        title={'Search for "' + tag + '"'}
        onClick={(e) => {
          e.stopPropagation()
          dispatch('setSearchQuery', tag)
        }}
      >
        {tag}
        <i
          className='icon edit'
          title={'Rename "' + tag + '" on every torrent'}
          onClick={(e) => this.startEditing(e)}
        >
          edit
        </i>
        <i
          className='icon remove'
          title='Remove tag'
          onClick={(e) => {
            e.stopPropagation()
            dispatch('removeTag', infoHash, tag)
          }}
        >
          close
        </i>
      </span>
    )
  }
}
