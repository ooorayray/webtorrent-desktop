const React = require('react')

const { dispatch } = require('../lib/dispatcher')
const Tags = require('../lib/tags')
const Search = require('../lib/search')

const MAX_OPTIONS = 50

// The "+ Tags" dropdown: type to filter known tags or make up a new one.
// An option's + (or Enter on the highlighted one) adds the tag and keeps the
// dropdown open, so several can be added in a row. Esc closes.
// Clicking an option adds it too. The pencil renames a tag everywhere; x
// deletes it everywhere (after asking); the "hide" icon on a recent tag
// removes it from the recent tags.
module.exports = class TagPicker extends React.Component {
  constructor (props) {
    super(props)
    this.state = {
      query: '',
      highlight: 0,
      openUp: false,
      renaming: null, // tag being renamed
      renameValue: '',
      confirmDelete: null // tag waiting for "Delete everywhere?" to be confirmed
    }
    this.rootRef = React.createRef()
    this.inputRef = React.createRef()
    this.renameRef = React.createRef()
    this.handleDocumentMouseDown = this.handleDocumentMouseDown.bind(this)
    this.handleKeyDown = this.handleKeyDown.bind(this)
    this.handleChange = this.handleChange.bind(this)
  }

  componentDidMount () {
    document.addEventListener('mousedown', this.handleDocumentMouseDown)
    if (this.inputRef.current) this.inputRef.current.focus()
    // Near the bottom of the window: open upwards instead
    const root = this.rootRef.current
    if (root && root.getBoundingClientRect().bottom > window.innerHeight - 8) {
      this.setState({ openUp: true })
    }
  }

  componentDidUpdate (prevProps, prevState) {
    if (this.state.renaming && this.state.renaming !== prevState.renaming && this.renameRef.current) {
      this.renameRef.current.focus()
      this.renameRef.current.select()
    }
  }

  componentWillUnmount () {
    this.saveRename() // Closed while renaming: keep the new name
    document.removeEventListener('mousedown', this.handleDocumentMouseDown)
  }

  // Click outside the dropdown (and outside its "+ Tags" button): close
  handleDocumentMouseDown (e) {
    const root = this.rootRef.current
    if (!root || root.contains(e.target)) return
    if (root.parentNode && root.parentNode.contains(e.target)) return
    dispatch('closeTagPicker')
  }

  getOptions () {
    const { state, torrentSummary } = this.props
    const applied = torrentSummary.tags || []
    const notApplied = (tag) => !Tags.hasTag(applied, tag)
    const query = Tags.cleanTag(this.state.query)
    const recentCount = getRecentCount(state)

    if (!query) {
      const recent = Tags.getRecentTags(state, recentCount).filter(notApplied)
      const others = Tags.getKnownTags(state)
        .filter((tag) => notApplied(tag) && !Tags.hasTag(recent, tag))
      return []
        .concat(recent.map((tag) => ({ tag, section: 'Recent' })))
        .concat(others.map((tag) => ({ tag, section: 'All tags' })))
        .slice(0, MAX_OPTIONS)
    }

    // Matches at the start of a word first, then anywhere
    const q = Search.normalize(query)
    const matches = []
    for (const tag of Tags.getKnownTags(state)) {
      if (!notApplied(tag)) continue
      const words = Search.normalize(tag)
      if (!words.includes(q)) continue
      const rank = words.startsWith(q) ? 0 : (' ' + words).includes(' ' + q) ? 1 : 2
      matches.push({ tag, rank })
    }
    matches.sort((a, b) => a.rank - b.rank)

    const options = []
    const exists = Tags.hasTag(applied, query) || matches.some((m) => m.tag.toLowerCase() === query.toLowerCase())
    if (!exists) options.push({ tag: query, isNew: true })
    return options.concat(matches.slice(0, MAX_OPTIONS).map(({ tag }) => ({ tag })))
  }

  addTag (tag) {
    dispatch('addTag', this.props.torrentSummary.infoHash, tag)
    this.setState({ query: '', highlight: 0 })
    if (this.inputRef.current) this.inputRef.current.focus()
  }

  startRename (tag) {
    this.saveRename()
    this.setState({ renaming: tag, renameValue: tag, confirmDelete: null })
  }

  // Back to typing in the search box
  stopRename (save) {
    if (!this.state.renaming) return
    if (save) this.saveRename()
    this.setState({ renaming: null })
    if (this.inputRef.current) this.inputRef.current.focus()
  }

  saveRename () {
    const { renaming, renameValue } = this.state
    if (renaming && renameValue.trim() && renameValue.trim() !== renaming) {
      dispatch('renameTag', renaming, renameValue)
    }
  }

  handleRenameKeyDown (e) {
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      this.stopRename(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      this.stopRename(false)
    }
  }

  deleteEverywhere (tag) {
    dispatch('deleteTagEverywhere', tag)
    this.setState({ confirmDelete: null, highlight: 0 })
    if (this.inputRef.current) this.inputRef.current.focus()
  }

  handleChange (e) {
    this.setState({ query: e.target.value, highlight: 0 })
  }

  handleKeyDown (e) {
    const options = this.getOptions()
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (this.state.confirmDelete) this.setState({ confirmDelete: null })
      else dispatch('closeTagPicker')
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const option = options[this.state.highlight]
      if (option) this.addTag(option.tag)
      else if (!this.state.query) dispatch('closeTagPicker')
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      this.setState({ highlight: Math.min(this.state.highlight + 1, options.length - 1) })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      this.setState({ highlight: Math.max(this.state.highlight - 1, 0) })
    }
  }

  renderOption (option, i) {
    const { tag, isNew } = option
    const key = (isNew ? 'new-' : 'tag-') + tag
    const className = 'option' + (i === this.state.highlight ? ' highlight' : '')
    // Mouse buttons on the icons: mousedown, not click, keeps the focus in the text box
    const onMouseDown = (action) => (e) => {
      e.preventDefault()
      e.stopPropagation()
      action()
    }

    if (this.state.confirmDelete === tag && !isNew) {
      const count = Tags.countTorrents(this.props.state, tag)
      return (
        <li key={key} className={className + ' confirm-delete'} onMouseDown={(e) => e.preventDefault()}>
          <span className='option-label ellipsis' title={tag}>
            Delete "{tag}"{count > 0 ? ` from ${count} torrent${count === 1 ? '' : 's'}` : ''}?
          </span>
          <span className='confirm-button danger' onMouseDown={onMouseDown(() => this.deleteEverywhere(tag))}>
            Delete
          </span>
          <span className='confirm-button' onMouseDown={onMouseDown(() => this.setState({ confirmDelete: null }))}>
            Cancel
          </span>
        </li>
      )
    }

    if (this.state.renaming === tag && !isNew) {
      return (
        <li key={key} className={className + ' renaming'}>
          <input
            ref={this.renameRef}
            type='text'
            className='rename'
            aria-label='Rename tag'
            spellCheck={false}
            value={this.state.renameValue}
            onChange={(e) => this.setState({ renameValue: e.target.value })}
            onKeyDown={(e) => this.handleRenameKeyDown(e)}
            onBlur={() => this.stopRename(true)}
          />
        </li>
      )
    }

    return (
      <li
        key={key}
        className={className}
        onMouseDown={(e) => {
          e.preventDefault()
          this.addTag(tag)
        }}
        onMouseEnter={() => this.setState({ highlight: i })}
      >
        <span className='option-label ellipsis' title={'Add "' + tag + '"'}>
          {isNew ? <span className='new-label'>New tag: </span> : null}
          {tag}
        </span>
        {isNew
          ? null
          : (
            <i
              className='icon tag-edit'
              title={'Rename "' + tag + '" on every torrent'}
              onMouseDown={onMouseDown(() => this.startRename(tag))}
            >
              edit
            </i>
            )}
        {option.section === 'Recent'
          ? (
            <i
              className='icon dismiss'
              title='Remove from recent tags'
              onMouseDown={onMouseDown(() => dispatch('dismissRecentTag', tag))}
            >
              visibility_off
            </i>
            )
          : null}
        {isNew
          ? null
          : (
            <i
              className='icon tag-delete'
              title={'Delete "' + tag + '" from every torrent and file'}
              onMouseDown={onMouseDown(() => this.setState({ confirmDelete: tag, renaming: null }))}
            >
              close
            </i>
            )}
        <i className='icon add' title={'Add "' + tag + '"'} onMouseDown={onMouseDown(() => this.addTag(tag))}>
          add
        </i>
      </li>
    )
  }

  render () {
    const options = this.getOptions()
    const items = []
    let lastSection = null
    options.forEach((option, i) => {
      if (option.section && option.section !== lastSection) {
        lastSection = option.section
        items.push(<li key={'section-' + option.section} className='section'>{option.section}</li>)
      }
      items.push(this.renderOption(option, i))
    })

    return (
      <div
        ref={this.rootRef}
        className={'tag-picker' + (this.state.openUp ? ' open-up' : '')}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <input
          ref={this.inputRef}
          type='text'
          placeholder='Type a tag...'
          aria-label='Tag'
          spellCheck={false}
          value={this.state.query}
          onChange={this.handleChange}
          onKeyDown={this.handleKeyDown}
        />
        {items.length > 0
          ? <ul>{items}</ul>
          : <div className='empty'>Type a tag and press Enter</div>}
      </div>
    )
  }
}

function getRecentCount (state) {
  const count = Number(state.saved.prefs.recentTagsCount)
  return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 5
}

module.exports.getRecentCount = getRecentCount
