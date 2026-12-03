const React = require('react')

const { dispatch } = require('../lib/dispatcher')
const Tags = require('../lib/tags')
const Search = require('../lib/search')

const MAX_OPTIONS = 50

// The "+ Tags" dropdown: type to filter known tags or make up a new one.
// Clicking an option (or its +) adds the tag and keeps the dropdown open, so
// several can be added in a row. Enter adds the highlighted option, Esc closes.
module.exports = class TagPicker extends React.Component {
  constructor (props) {
    super(props)
    this.state = { query: '', highlight: 0, openUp: false }
    this.rootRef = React.createRef()
    this.inputRef = React.createRef()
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

  componentWillUnmount () {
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

  handleChange (e) {
    this.setState({ query: e.target.value, highlight: 0 })
  }

  handleKeyDown (e) {
    const options = this.getOptions()
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      dispatch('closeTagPicker')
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

  render () {
    const options = this.getOptions()
    const items = []
    let lastSection = null
    options.forEach((option, i) => {
      if (option.section && option.section !== lastSection) {
        lastSection = option.section
        items.push(<li key={'section-' + option.section} className='section'>{option.section}</li>)
      }
      items.push(
        <li
          key={(option.isNew ? 'new-' : 'tag-') + option.tag}
          className={'option' + (i === this.state.highlight ? ' highlight' : '')}
          // mousedown, not click: keeps the focus in the text box
          onMouseDown={(e) => {
            e.preventDefault()
            this.addTag(option.tag)
          }}
          onMouseEnter={() => this.setState({ highlight: i })}
        >
          <span className='option-label ellipsis'>
            {option.isNew ? <span className='new-label'>New tag: </span> : null}
            {option.tag}
          </span>
          {option.section === 'Recent'
            ? (
              <i
                className='icon dismiss'
                title='Remove from recent tags'
                onMouseDown={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  dispatch('dismissRecentTag', option.tag)
                }}
              >
                close
              </i>
              )
            : null}
          <i className='icon add' title={'Add "' + option.tag + '"'}>add</i>
        </li>
      )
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
