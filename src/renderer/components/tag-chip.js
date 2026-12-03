const React = require('react')

const { dispatch } = require('../lib/dispatcher')

// A tag applied to a torrent. Click it to search for it, x to remove it from
// this torrent. (Tags are renamed from the "+ Tags" dropdown.)
module.exports = function TagChip ({ tag, infoHash }) {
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
