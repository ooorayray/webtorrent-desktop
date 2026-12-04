// The clipboard, through the main process: Electron 44 removed the
// `clipboard` module from renderer processes (see main/ipc.js).

module.exports = {
  readText,
  writeText
}

const { ipcRenderer } = require('electron')

// Resolves with the clipboard's text ('' if there's none)
function readText () {
  return ipcRenderer.invoke('clipboardReadText')
    .then((text) => text || '')
    .catch((err) => {
      console.error('Could not read the clipboard', err)
      return ''
    })
}

function writeText (text) {
  ipcRenderer.send('clipboardWriteText', String(text))
}
