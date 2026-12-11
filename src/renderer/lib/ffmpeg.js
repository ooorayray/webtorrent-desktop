// Finds (or downloads) an FFmpeg executable, and asks it about media files.
// Used by transcoder.js to play formats Chromium can't.
//
// Where FFmpeg comes from, in order:
//   1. The path set in Preferences
//   2. An existing install: on the PATH, or where winget, Chocolatey, Scoop,
//      Homebrew... put it
//   3. A copy downloaded into the config folder (the user is asked first),
//      from https://github.com/eugeneware/ffmpeg-static: a single static
//      binary per platform, gzipped

module.exports = {
  find,
  download,
  canDownload,
  getDownloadPath,
  probe,
  findKeyframe,
  getH264Encoder
}

const cp = require('child_process')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const config = require('../../config')

const IS_WINDOWS = process.platform === 'win32'
const EXE = IS_WINDOWS ? 'ffmpeg.exe' : 'ffmpeg'
const DOWNLOAD_VERSION = 'b6.1.1'
const DOWNLOAD_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${DOWNLOAD_VERSION}/`
const DOWNLOAD_PLATFORMS = ['win32-x64', 'win32-ia32', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'linux-ia32']
const DOWNLOAD_SIZE_MB = 30

// Returns { path, source: 'preferences' | 'system' | 'downloaded' } or null
function find (prefPath) {
  if (prefPath && isFile(prefPath)) return { path: prefPath, source: 'preferences' }
  const system = findSystem()
  if (system) return { path: system, source: 'system' }
  if (isFile(getDownloadPath())) return { path: getDownloadPath(), source: 'downloaded' }
  return null
}

function findSystem () {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const env = process.env
  if (IS_WINDOWS) {
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
    if (env.ProgramData) dirs.push(path.join(env.ProgramData, 'chocolatey', 'bin'))
    if (env.USERPROFILE) dirs.push(path.join(env.USERPROFILE, 'scoop', 'shims'))
    if (env.ProgramFiles) dirs.push(path.join(env.ProgramFiles, 'ffmpeg', 'bin'))
    dirs.push('C:\\ffmpeg\\bin')
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin')
  }
  for (const dir of dirs) {
    const file = path.join(dir.replace(/^"|"$/g, ''), EXE)
    if (isFile(file)) return file
  }
  return null
}

function isFile (file) {
  try {
    return fs.statSync(file).isFile()
  } catch (err) {
    return false
  }
}

function getDownloadPath () {
  return path.join(config.CONFIG_PATH, 'ffmpeg', EXE)
}

function getPlatformName () {
  return process.platform + '-' + process.arch
}

// { sizeMB } if there's a download for this platform, or null
function canDownload () {
  return DOWNLOAD_PLATFORMS.includes(getPlatformName()) ? { sizeMB: DOWNLOAD_SIZE_MB } : null
}

// Downloads FFmpeg into the config folder. onProgress(fraction 0..1),
// onDone(err, path)
function download (onProgress, onDone) {
  if (!canDownload()) return onDone(new Error('No FFmpeg download for ' + getPlatformName()))
  const get = require('simple-get')
  const target = getDownloadPath()
  const temp = target + '.download'
  fs.mkdirSync(path.dirname(target), { recursive: true })

  get({ url: DOWNLOAD_BASE + 'ffmpeg-' + getPlatformName() + '.gz', timeout: 60 * 1000 }, (err, res) => {
    if (err) return onDone(err)
    if (res.statusCode !== 200) {
      res.resume()
      return onDone(new Error('FFmpeg download failed: HTTP ' + res.statusCode))
    }
    const total = Number(res.headers['content-length']) || 0
    let received = 0
    res.on('data', (chunk) => {
      received += chunk.length
      if (total) onProgress(Math.min(received / total, 1))
    })

    const out = fs.createWriteStream(temp, { mode: 0o755 })
    let failed = false
    const fail = (err) => {
      if (failed) return
      failed = true
      out.destroy()
      fs.unlink(temp, () => {})
      onDone(err)
    }
    res.on('error', fail)
    out.on('error', fail)
    res.pipe(zlib.createGunzip()).on('error', fail).pipe(out)
    out.on('finish', () => {
      if (failed) return
      fs.rename(temp, target, (err) => {
        if (err) return fail(err)
        onDone(null, target)
      })
    })
  })

  // Its license (GPL), next to it. Best effort.
  require('simple-get').concat(DOWNLOAD_BASE + getPlatformName() + '.LICENSE', (err, res, data) => {
    if (!err && res.statusCode === 200) {
      fs.writeFile(path.join(path.dirname(target), 'LICENSE.txt'), data, () => {})
    }
  })
}

// Reads a file's streams: calls onDone(err, info) with
//   { duration, start, video: {codec, profile, pixFmt, tenBit, interlaced} | null,
//     audio: [{codec, index, language}] }
// `input` can be a path or a URL (eg. the torrent's local HTTP server)
function probe (ffmpegPath, input, onDone) {
  run(ffmpegPath, ['-hide_banner', '-nostdin', '-i', input], 2 * 60 * 1000, (err, stdout, stderr) => {
    // Without an output file, FFmpeg always "fails": the info is in stderr
    const info = parseProbe(stderr)
    if (!info) return onDone(new Error(lastLine(stderr) || (err && err.message) || 'FFmpeg could not read the file'))
    onDone(null, info)
  })
}

function parseProbe (text) {
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text)
  const streams = text.split(/\r?\n/).filter((line) => /^\s*Stream #0:/.test(line))
  if (streams.length === 0) return null

  const start = /Duration: [^,]*, start: (-?\d+(?:\.\d+)?)/.exec(text)
  const info = {
    duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null,
    start: start ? Number(start[1]) : 0,
    video: null,
    audio: []
  }
  for (const line of streams) {
    // Stream #0:1[0x1100](eng): Audio: ac3 (AC-3 / 0x2000), 48000 Hz, 5.1(side), fltp, 384 kb/s
    const m = /Stream #0:\d+(?:\[[^\]]*\])?(?:\(([^)]*)\))?: (\w+): ([^\s,]+)( \(([^)]*)\))?(.*)$/.exec(line)
    if (!m) continue
    const [, language, kind, codec, , profile, rest] = m
    if (kind === 'Video' && !info.video && !/\(attached pic\)/.test(line)) {
      // ..., yuv420p10le(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 23.98 fps, 23.98 tbr, ...
      const pixFmt = (/,\s*([a-z0-9_]+)(?:\(|,|$)/.exec(rest) || [])[1] || ''
      const size = /, (\d{2,5})x(\d{2,5})\b/.exec(rest)
      const sar = /\[SAR (\d+):(\d+)/.exec(rest)
      const fps = /, (\d+(?:\.\d+)?)(k?) fps/.exec(rest) || /, (\d+(?:\.\d+)?)(k?) tbr/.exec(rest)
      info.video = {
        codec,
        profile: profile || '',
        pixFmt,
        tenBit: /p1[0-6](le|be)?$|^p010/.test(pixFmt) || /\b1[0-2]\b/.test(profile || ''),
        interlaced: /(top|bottom) (coded )?first/.test(rest),
        width: size ? Number(size[1]) : 0,
        height: size ? Number(size[2]) : 0,
        sar: sar && Number(sar[1]) > 0 && Number(sar[2]) > 0 ? Number(sar[1]) / Number(sar[2]) : 1,
        fps: fps ? Number(fps[1]) * (fps[2] ? 1000 : 1) : null,
        bt709: /\bbt709\b/.test(rest) ? true : /\b(bt470bg|smpte170m)\b/.test(rest) ? false : null
      }
    } else if (kind === 'Audio') {
      info.audio.push({ codec, index: info.audio.length, language: language || '' })
    }
  }
  return info
}

// The time (seconds) of the keyframe a seek to `time` lands on, which is
// where a stream copied with -ss starts
function findKeyframe (ffmpegPath, input, time, start, onDone) {
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', String(time), '-i', input,
    '-map', '0:v:0', '-c', 'copy', '-copyts', '-frames:v', '1', '-f', 'framemd5', '-']
  run(ffmpegPath, args, 60 * 1000, (err, stdout) => {
    // #tb 0: 1/1000
    // 0,       9926,      10006,       40,    11021, 0bd52c0a...
    const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(stdout)
    const frame = /^0,\s*(-?\d+),\s*(-?\d+),/m.exec(stdout)
    if (err || !tb || !frame) return onDone(err || new Error('No keyframe found'))
    const seconds = Number(frame[2]) * Number(tb[1]) / Number(tb[2]) - (start || 0)
    onDone(null, Math.max(0, seconds))
  })
}

// The fastest H.264 encoder that works here: NVIDIA, Intel or AMD hardware,
// or else x264 in software. Each is tried on one tiny frame. Cached.
let encoderPromise = null
function getH264Encoder (ffmpegPath, onDone) {
  if (!encoderPromise) {
    encoderPromise = new Promise((resolve) => {
      const candidates = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_videotoolbox']
      const tryNext = () => {
        const encoder = candidates.shift()
        if (!encoder) return resolve('libx264')
        const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi',
          '-i', 'color=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', encoder, '-f', 'null', '-']
        run(ffmpegPath, args, 20 * 1000, (err) => {
          if (err) return tryNext()
          resolve(encoder)
        })
      }
      tryNext()
    })
  }
  encoderPromise.then((encoder) => onDone(encoder))
}

function run (ffmpegPath, args, timeout, onDone) {
  cp.execFile(ffmpegPath, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 },
    (err, stdout, stderr) => onDone(err, String(stdout || ''), String(stderr || '')))
}

function lastLine (text) {
  return String(text || '').trim().split(/\r?\n/).pop()
}
