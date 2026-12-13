/* global MediaSource */

// Plays media Chromium can't, by converting it with FFmpeg as it plays.
//
// FFmpeg writes fragmented MP4, which is fed to the <video> tag through Media
// Source Extensions (MSE). (Chromium won't play fragmented MP4 straight from
// an HTTP stream of unknown length; MSE is made for it.)
//
//   * Re-wrap: video Chromium can decode (H.264, and HEVC, VP9 or AV1 where
//     supported) is copied as-is; only the audio is converted, to AAC, unless
//     it's AAC already. Cheap, for most MKV/MP4 files.
//   * Convert: other video (XviD/DivX, WMV, MPEG-2, 10-bit H.264...) is
//     converted to H.264, on the graphics card when possible.
//   * Decode: that other video isn't converted: FFmpeg only decodes it, and
//     frame-player.js shows it (Preferences > Playback, on by default).
//
// A stream can't be seeked like a file: each seek starts FFmpeg again at the
// new time (see getStartTime), and the player adds that start time to the
// <video> tag's own clock. A re-wrapped stream starts at the keyframe before
// the requested time; a converted one starts exactly there. MSE takes one
// audio track per stream, so switching tracks restarts it too.

module.exports = {
  createSession,
  getStartTime,
  openStream,
  isAlwaysConverted,
  stopAll
}

const cp = require('child_process')
const path = require('path')

const FFmpeg = require('./ffmpeg')
const FramePlayer = require('./frame-player')
const MpvPlayer = require('./mpv-player')

// Extensions Chromium never plays: go straight to FFmpeg
const ALWAYS_CONVERT = ['.avi', '.wmv', '.asf', '.flv', '.mpg', '.mpeg', '.m2ts', '.mts', '.vob', '.3gp', '.wma']
const BUFFER_AHEAD = 60 // seconds: stop reading from FFmpeg past this
const KEEP_BEHIND = 30 // seconds: free what was played longer ago than this
// Bytes read from FFmpeg but not given to the <video> tag yet: stop reading
// past this. (Re-wrapping is hundreds of times faster than playing: without
// a limit, minutes of video come in the first second, Chromium's buffer
// overflows, and it throws away video near where it's playing. The picture
// freezes while the sound goes on.)
const MAX_QUEUED = 4 * 1024 * 1024

const openStreams = new Set()
let nextId = 1

function isAlwaysConverted (fileName) {
  return ALWAYS_CONVERT.includes(path.extname(fileName || '').toLowerCase())
}

// Probes the file and decides how to convert it. Calls onDone(err, session):
//   { id, info, duration, mode: 'remux' | 'convert' | 'decode', copyVideo, encoder }
// forceConvert: convert the video even if it looks playable (the re-wrapped
// stream didn't play). decode: decode video that needs converting instead
// (see frame-player.js)
function createSession ({ ffmpegPath, input, type, forceConvert, decode }, onDone) {
  FFmpeg.probe(ffmpegPath, input, (err, info) => {
    if (err) return onDone(err)
    const hasVideo = type === 'video' && !!info.video
    if (!hasVideo && info.audio.length === 0) {
      return onDone(new Error('FFmpeg found no ' + type + ' in this file'))
    }
    const copyVideo = hasVideo && !forceConvert && canPlayVideo(info.video)
    const decodeVideo = hasVideo && !copyVideo && decode && !!FramePlayer.getGeometry(info.video)
    const finish = (encoder) => onDone(null, {
      id: String(nextId++),
      ffmpegPath,
      input,
      info,
      type,
      hasVideo,
      hasAudio: info.audio.length > 0,
      copyVideo,
      encoder,
      duration: info.duration,
      mode: decodeVideo ? 'decode' : hasVideo && !copyVideo ? 'convert' : 'remux'
    })
    if (!hasVideo || copyVideo || decodeVideo) finish(null)
    else FFmpeg.getH264Encoder(ffmpegPath, finish)
  })
}

// Seeking to `time`: calls onDone({ seek, offset }), where `seek` is what to
// ask FFmpeg for and `offset` where its stream really starts: the keyframe
// before `time` when the video is copied. (FFmpeg must be asked for the same
// time it was asked here: asked for the keyframe's own time, it would go
// back one more.)
function getStartTime (session, time, onDone) {
  time = Math.max(0, Math.min(time, (session.duration || Infinity) - 1))
  if (time < 0.5) return onDone({ seek: 0, offset: 0 })
  if (!session.copyVideo) return onDone({ seek: time, offset: time })
  FFmpeg.findKeyframe(session.ffmpegPath, session.input, time, session.info.start, (err, keyframe) => {
    onDone({ seek: time, offset: err ? time : keyframe })
  })
}

// Starts FFmpeg at `seek` seconds. Returns { url, close() }: `url` is for
// the <video> tag's src. getTime(): the <video> tag's currentTime, to know
// how far ahead it's buffered. onError(message): the stream failed.
function openStream (session, { seek, audioIndex, getTime, onError }) {
  const mediaSource = new MediaSource()
  const url = URL.createObjectURL(mediaSource)
  let child = null
  let sourceBuffer = null
  let queue = []
  let queuedBytes = 0
  let ended = false
  let closed = false
  let gotData = false
  let stderr = ''
  let timer = null

  const stream = { url, close }
  openStreams.add(stream)

  const fail = (message) => {
    if (closed) return
    close()
    onError(message)
  }

  mediaSource.addEventListener('sourceopen', () => {
    if (closed) return
    try {
      sourceBuffer = mediaSource.addSourceBuffer(getMimeType(session))
    } catch (err) {
      return fail('This video format is not supported: ' + err.message)
    }
    sourceBuffer.addEventListener('updateend', pump)
    sourceBuffer.addEventListener('error', () => fail('Could not play the converted stream'))

    const audioTrack = session.info.audio[audioIndex] || session.info.audio[0]
    child = cp.spawn(session.ffmpegPath, buildArgs(session, seek, audioTrack), { windowsHide: true })
    child.stdout.on('data', (chunk) => {
      gotData = true
      queue.push(chunk)
      queuedBytes += chunk.length
      if (queuedBytes > MAX_QUEUED) child.stdout.pause() // See manageBuffer
      pump()
    })
    child.stdout.on('end', () => {
      ended = true
      pump()
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    child.on('error', (err) => fail('Could not run FFmpeg: ' + err.message))
    child.on('exit', (code) => {
      if (code && !closed) {
        console.warn('FFmpeg exited with code ' + code + ': ' + stderr.trim())
        if (!gotData) fail(stderr.trim().split(/\r?\n/).pop() || 'FFmpeg failed')
      }
    })

    // Don't read (much) further ahead than needed, and free what was played
    timer = setInterval(manageBuffer, 1000)
  }, { once: true })

  function pump () {
    if (closed || !sourceBuffer || sourceBuffer.updating) return
    if (queue.length > 0) {
      if (bufferedAhead() > BUFFER_AHEAD) return // manageBuffer calls again
      const data = queue.length === 1 ? queue[0] : Buffer.concat(queue)
      queue = []
      queuedBytes = 0
      try {
        sourceBuffer.appendBuffer(data)
      } catch (err) {
        if (err.name !== 'QuotaExceededError') return fail('Could not play the converted stream: ' + err.message)
        queue.unshift(data) // Buffer full: free some, then try again
        queuedBytes = data.length
        freeBehind(0)
        setTimeout(pump, 500)
      }
    } else if (ended && mediaSource.readyState === 'open') {
      try {
        mediaSource.endOfStream()
      } catch (err) {}
    }
  }

  // Seconds buffered past where it's playing
  function bufferedAhead () {
    const buffered = sourceBuffer.buffered
    return buffered.length ? buffered.end(buffered.length - 1) - getTime() : 0
  }

  // Read more from FFmpeg once there's room, and give it to the <video>
  function manageBuffer () {
    if (closed || !sourceBuffer || !child) return
    freeBehind(KEEP_BEHIND)
    if (queuedBytes <= MAX_QUEUED && bufferedAhead() <= BUFFER_AHEAD) child.stdout.resume()
    else child.stdout.pause()
    pump()
  }

  function freeBehind (keep) {
    if (!sourceBuffer || sourceBuffer.updating) return
    const buffered = sourceBuffer.buffered
    const until = getTime() - keep
    if (buffered.length && buffered.start(0) < until - 1) {
      try {
        sourceBuffer.remove(0, until)
      } catch (err) {}
    }
  }

  function close () {
    if (closed) return
    closed = true
    openStreams.delete(stream)
    clearInterval(timer)
    if (child) child.kill()
    queue = []
    URL.revokeObjectURL(url)
  }

  return stream
}

function stopAll () {
  for (const stream of Array.from(openStreams)) stream.close()
  FramePlayer.closeAll()
  MpvPlayer.closeAll()
}

function getMimeType (session) {
  const codecs = []
  if (session.hasVideo) codecs.push(session.copyVideo ? getVideoCodecString(session.info.video) : 'avc1.640033')
  if (session.hasAudio) codecs.push('mp4a.40.2')
  return (session.hasVideo ? 'video' : 'audio') + '/mp4; codecs="' + codecs.join(', ') + '"'
}

function getVideoCodecString (video) {
  switch (video.codec) {
    case 'hevc': return video.tenBit ? 'hvc1.2.4.L153.90' : 'hvc1.1.6.L153.90'
    case 'vp9': return video.tenBit ? 'vp09.02.51.10' : 'vp09.00.51.08'
    case 'av1': return video.tenBit ? 'av01.0.13M.10' : 'av01.0.13M.08'
    default: return 'avc1.640033'
  }
}

// Can Chromium decode this video stream, in MP4, through MSE?
function canPlayVideo (video) {
  const yuv420 = !video.pixFmt || /^(yuv420p|yuvj420p|nv12|yuv420p10le|p010le)$/.test(video.pixFmt)
  if (!yuv420) return false
  if (video.codec === 'h264') return !video.tenBit // Chromium only decodes 8-bit H.264
  if (!['hevc', 'vp9', 'av1'].includes(video.codec)) return false
  return MediaSource.isTypeSupported('video/mp4; codecs="' + getVideoCodecString(video) + '"')
}

function buildArgs (session, seek, audioTrack) {
  const { info, input } = session
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error']
  if (seek > 0) args.push('-ss', String(seek))
  args.push('-i', input)

  if (session.hasVideo) {
    args.push('-map', '0:v:0')
    if (session.copyVideo) {
      args.push('-c:v', 'copy')
      if (info.video.codec === 'hevc') args.push('-tag:v', 'hvc1') // What MSE expects
    } else {
      if (info.video.interlaced) args.push('-vf', 'yadif')
      args.push(...encoderArgs(session.encoder))
    }
  } else {
    args.push('-vn')
  }

  if (audioTrack) {
    args.push('-map', `0:a:${audioTrack.index}`)
    if (audioTrack.codec === 'aac') args.push('-c:a', 'copy')
    else args.push('-c:a', 'aac', '-b:a', '192k')
  }

  args.push('-sn', '-dn', '-avoid_negative_ts', 'make_zero',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration', '500000', 'pipe:1')
  return args
}

function encoderArgs (encoder) {
  switch (encoder) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '21', '-b:v', '0', '-pix_fmt', 'yuv420p']
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-global_quality', '23', '-pix_fmt', 'nv12']
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '21', '-qp_p', '23', '-pix_fmt', 'yuv420p']
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p']
    default:
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p']
  }
}
