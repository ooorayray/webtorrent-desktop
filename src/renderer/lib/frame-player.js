/* global AudioContext */

// Plays video Chromium can't decode (XviD/DivX, MPEG-2, WMV, 10-bit H.264...)
// without converting it: FFmpeg only decodes it, and the player shows the
// frames itself, the way VLC does.
//
//   * Video: FFmpeg decodes to raw YUV 4:2:0 frames, at a constant frame rate,
//     through a pipe. They're drawn on a <canvas> with WebGL (YUV to RGB in a
//     shader).
//   * Audio: a second FFmpeg decodes the selected track to 32-bit float PCM,
//     played through Web Audio. The audio is the clock: each video frame is
//     shown when the audio reaches its time. (Without audio, the clock is
//     performance.now().)
//
// Nothing is encoded: the cost is decoding, on the graphics card for HEVC,
// VP9 and AV1. Seeking restarts both FFmpegs exactly at the time asked.
// Bigger than 1080p is scaled down: a 4K frame is 12 MB, too much to pipe 30
// times a second.
//
// One player at a time (getActive). The <canvas> can change (the mini player,
// the picture-in-picture window): attachCanvas, from its ref, follows it.

module.exports = {
  create,
  getActive,
  attachCanvas,
  closeAll,
  getGeometry
}

const cp = require('child_process')

const MAX_PIXELS = 1920 * 1088 // Bigger is scaled down to this many pixels
const VIDEO_AHEAD = 2 // seconds of decoded frames to hold, at most...
const VIDEO_MAX_BYTES = 192 * 1024 * 1024 // ...and at most this much memory
const AUDIO_AHEAD = 4 // seconds of audio scheduled ahead
const START_AUDIO = 0.3 // seconds of audio buffered before (re)starting
const START_VIDEO = 0.3 // seconds of video buffered before (re)starting
const AUDIO_LOW = 0.1 // seconds of audio left: stall (wait for more)
const HWACCEL_CODECS = ['hevc', 'vp9', 'av1'] // Heavy enough to decode on the GPU

let active = null
let canvasEl = null

function create (session, callbacks) {
  closeAll()
  active = new FramePlayer(session, callbacks)
  if (canvasEl) active.setCanvas(canvasEl)
  return active
}

function getActive () {
  return active
}

// The <canvas> ref: called with the element when it's mounted, null when
// it's unmounted (it moves to another window and back)
function attachCanvas (el) {
  if (el) canvasEl = el
  else if (canvasEl && !canvasEl.isConnected) canvasEl = null
  if (active) active.setCanvas(canvasEl)
}

function closeAll () {
  if (active) active.close()
  active = null
}

// The size FFmpeg outputs (even, at most MAX_PIXELS), and the size to show
// it at (non-square pixels, eg. DVDs, stretched). null if unknown.
function getGeometry (video) {
  if (!video || !(video.width > 0) || !(video.height > 0)) return null
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (video.width * video.height)))
  const width = 2 * Math.round(video.width * scale / 2)
  const height = 2 * Math.round(video.height * scale / 2)
  const sar = video.sar > 0 ? video.sar : 1
  return {
    width,
    height,
    displayWidth: Math.round(width * Math.max(sar, 1)),
    displayHeight: Math.round(height / Math.min(sar, 1)),
    bt709: video.bt709 != null ? video.bt709 : height >= 720
  }
}

// The frame rate to output, as an FFmpeg rational ("24000/1001") and number
function getFrameRate (fps) {
  if (!(fps >= 5)) fps = 25 // Unknown
  fps = Math.min(fps, 60)
  for (const base of [24, 30, 48, 60]) {
    const ntsc = base * 1000 / 1001
    if (Math.abs(fps - ntsc) < 0.01) return { str: base * 1000 + '/1001', value: ntsc }
  }
  const value = Math.round(fps * 1000) / 1000
  return { str: String(value), value }
}

// FFmpeg's atempo takes 0.5 to 100: chain it below
function tempoFilter (rate) {
  if (!(rate > 0) || Math.abs(rate - 1) < 0.001) return ''
  const filters = []
  while (rate < 0.5) {
    filters.push('atempo=0.5')
    rate /= 0.5
  }
  filters.push('atempo=' + rate.toFixed(4))
  return ',' + filters.join(',')
}

class FramePlayer {
  // callbacks: { onReady, onTimeUpdate, onStalled, onEnded, onError }
  constructor (session, callbacks) {
    this.session = session
    this.callbacks = callbacks
    this.geo = getGeometry(session.info.video)
    this.fps = getFrameRate(session.info.video.fps)
    this.frameSize = this.geo.width * this.geo.height * 3 / 2
    this.maxFrames = Math.max(4, Math.min(
      Math.ceil(VIDEO_AHEAD * this.fps.value),
      Math.floor(VIDEO_MAX_BYTES / this.frameSize)))

    this.hasAudio = session.hasAudio
    this.audioIndex = 0
    this.paused = true
    this.volume = 1
    this.rate = 1
    this.run = null // The FFmpegs since the last seek: see seek()
    this.stoppedAt = 0 // getTime() without them
    this.current = null // The frame on screen: { index, buf }
    this.dirty = false // `current` isn't drawn yet
    this.pool = [] // Frame buffers to reuse
    this.renderer = null
    this.raf = null
    this.readyFired = false
    this.lastTimeUpdate = 0
    this.closed = false

    if (this.hasAudio) {
      this.ctx = new AudioContext({ latencyHint: 'playback' })
      this.master = this.ctx.createGain()
      this.master.connect(this.ctx.destination)
      this.ctxRunning = false // Wanted: see syncContext()
      this.ctxBusy = false
      this.ctx.suspend()
      this.heard = 0 // The audio clock, in context time: see audioClock()
    }

    this.timer = setInterval(() => this.tick(), 50)
    this.scheduleAnimationFrame()
  }

  // Where the file is, in seconds
  getTime () {
    const run = this.run
    if (!run) return this.stoppedAt
    if (run.finished) return run.finalTime
    if (!run.started) return run.start
    let elapsed
    if (this.hasAudio) {
      elapsed = this.audioClock() - run.base
    } else {
      elapsed = run.acc + (run.since != null ? (performance.now() - run.since) / 1000 : 0)
    }
    const time = run.start + Math.max(0, elapsed) * run.rate
    const duration = this.session.duration
    return duration ? Math.min(time, duration) : time
  }

  // (Re)starts FFmpeg at `time` (seconds), with the given audio track
  seek (time, { audioIndex } = {}) {
    if (this.closed) return
    if (Number.isInteger(audioIndex)) this.audioIndex = audioIndex
    this.stopRun()
    const session = this.session
    const run = this.run = {
      start: Math.max(0, time),
      rate: this.rate,
      started: false,
      stalled: false,
      finished: false,
      frames: [], // Decoded, not yet shown
      received: 0, // Frames received so far: the index of the next one
      partial: null, // The frame being received, and how much of it
      partialOff: 0,
      shown: -1, // The index of the last frame shown
      videoEnded: false,
      audioEnded: !this.hasAudio,
      audioPending: [], // AudioBuffers, until the clock starts
      pendingDuration: 0,
      leftover: null, // Bytes of a sample split between two chunks
      nextAudio: 0, // Context time where the next AudioBuffer goes
      base: 0, // Context time where run.start is heard
      acc: 0, // Without audio: seconds played so far...
      since: null, // ...plus since this performance.now(), while running
      gain: null,
      video: null,
      audio: null
    }

    run.video = this.spawn(run, buildVideoArgs(session, this.geo, this.fps, run.start),
      (chunk) => this.onVideoData(run, chunk),
      () => this.onVideoEnd(run))

    if (this.hasAudio) {
      run.gain = this.ctx.createGain()
      run.gain.connect(this.master)
      const track = session.info.audio[this.audioIndex] || session.info.audio[0]
      run.audio = this.spawn(run, buildAudioArgs(session, track, run.start, run.rate, this.ctx.sampleRate),
        (chunk) => this.onAudioData(run, chunk),
        () => { run.audioEnded = true })
    }
    this.applyRunning()
  }

  setPaused (paused) {
    if (this.paused === paused) return
    this.paused = paused
    this.applyRunning()
  }

  setVolume (volume) {
    if (!Number.isFinite(volume) || volume === this.volume) return
    this.volume = volume
    if (this.master) this.master.gain.value = volume
  }

  // The audio is sped up by FFmpeg: start it again at the new speed
  setRate (rate) {
    if (!(rate > 0) || rate === this.rate) return
    this.rate = rate
    if (this.run) this.seek(this.getTime())
  }

  setCanvas (el) {
    if (this.renderer && this.renderer.canvas === el) return
    if (this.renderer) this.renderer.destroy()
    this.renderer = null
    if (el) {
      try {
        this.renderer = new Renderer(el, this.geo)
      } catch (err) {
        return this.fail('Could not draw the video: ' + err.message)
      }
      this.dirty = true
    }
    this.scheduleAnimationFrame()
  }

  close () {
    if (this.closed) return
    this.closed = true
    this.stopRun()
    clearInterval(this.timer)
    if (this.raf) this.raf.win.cancelAnimationFrame(this.raf.id)
    if (this.renderer) this.renderer.destroy()
    if (this.ctx) this.ctx.close().catch(() => {})
    this.pool = []
    this.current = null
    if (active === this) active = null
  }

  // ---- FFmpeg ----

  spawn (run, args, onData, onEnd) {
    const child = cp.spawn(this.session.ffmpegPath, args, { windowsHide: true })
    let stderr = ''
    let gotData = false
    child.stdout.on('data', (chunk) => {
      if (this.run !== run) return
      gotData = true
      onData(chunk)
    })
    child.stdout.on('end', () => {
      if (this.run === run) onEnd()
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    child.getErrors = () => stderr.trim()
    child.on('error', (err) => {
      if (this.run === run) this.fail('Could not run FFmpeg: ' + err.message)
    })
    child.on('exit', (code) => {
      if (!code || this.run !== run) return
      console.warn('FFmpeg exited with code ' + code + ': ' + stderr.trim())
      if (!gotData) this.fail(stderr.trim().split(/\r?\n/).pop() || 'FFmpeg failed')
    })
    return child
  }

  stopRun () {
    const run = this.run
    if (!run) return
    this.stoppedAt = this.getTime()
    this.run = null
    for (const child of [run.video, run.audio]) {
      if (!child) continue
      child.stdout.destroy()
      child.kill()
    }
    if (run.gain) run.gain.disconnect() // Silences what's scheduled
    for (const frame of run.frames) this.recycle(frame.buf)
    if (run.partial) this.recycle(run.partial)
    run.frames = []
  }

  fail (message) {
    if (this.closed) return
    this.stopRun()
    this.callbacks.onError(message)
  }

  // ---- Video ----

  onVideoData (run, chunk) {
    const size = this.frameSize
    let off = 0
    while (off < chunk.length) {
      if (!run.partial) {
        run.partial = this.pool.pop() || new Uint8Array(size)
        run.partialOff = 0
      }
      const n = Math.min(chunk.length - off, size - run.partialOff)
      run.partial.set(chunk.subarray(off, off + n), run.partialOff)
      off += n
      run.partialOff += n
      if (run.partialOff === size) {
        run.frames.push({ index: run.received++, buf: run.partial })
        run.partial = null
      }
    }
    if (run.frames.length >= this.maxFrames) run.video.stdout.pause()
  }

  frameTime (run, index) {
    return run.start + index / this.fps.value
  }

  // Moves on to the last frame that's due at `time`; the ones before it are
  // dropped (too late)
  advanceFrames (run, time) {
    while (run.frames.length && this.frameTime(run, run.frames[0].index) <= time) {
      if (this.current) this.recycle(this.current.buf)
      this.current = run.frames.shift()
      run.shown = this.current.index
      this.dirty = true
    }
  }

  recycle (buf) {
    if (buf.length === this.frameSize && this.pool.length < this.maxFrames + 4) this.pool.push(buf)
  }

  scheduleAnimationFrame () {
    if (this.closed) return
    // The canvas's own window: the picture-in-picture window keeps drawing
    // while the main one is minimized
    const win = (this.renderer && this.renderer.canvas.ownerDocument.defaultView) || window
    if (this.raf) {
      if (this.raf.win === win) return
      this.raf.win.cancelAnimationFrame(this.raf.id)
    }
    this.raf = { win, id: win.requestAnimationFrame(() => this.onAnimationFrame()) }
  }

  onAnimationFrame () {
    this.raf = null
    if (this.closed) return
    try {
      const run = this.run
      if (run && run.started) this.advanceFrames(run, this.getTime())
      if (this.dirty && this.renderer && this.current) {
        this.dirty = false
        this.renderer.draw(this.current.buf)
        this.lastDrawAt = performance.now()
      }
    } catch (err) {
      console.error('FramePlayer: could not draw a frame', err)
    } finally {
      this.scheduleAnimationFrame() // Whatever happens, keep drawing
    }
  }

  // The video FFmpeg is done. Before the end of the file, it failed: tick()
  // starts it again there
  onVideoEnd (run) {
    run.videoEnded = true
    const end = this.frameTime(run, run.received)
    const duration = this.session.duration
    if (duration && end < duration - 2) {
      run.videoEndedEarly = true
      console.warn(`FramePlayer: FFmpeg's video stopped at ${end.toFixed(2)} s, before the end ` +
        `(${duration.toFixed(2)} s). FFmpeg said: ${run.video.getErrors() || '(nothing)'}`)
    }
  }

  // What the player is doing, for the console
  describe () {
    const run = this.run
    const info = {
      time: this.getTime(),
      paused: this.paused,
      fps: this.fps.str,
      frame: this.geo.width + 'x' + this.geo.height,
      renderer: !!this.renderer,
      canvasConnected: !!(this.renderer && this.renderer.canvas.isConnected),
      contextLost: !!(this.renderer && this.renderer.gl.isContextLost()),
      animationFrameScheduled: !!this.raf,
      sinceLastDraw: Math.round(performance.now() - (this.lastDrawAt || 0)) + ' ms',
      pool: this.pool.length
    }
    if (run) {
      Object.assign(info, {
        start: run.start,
        started: run.started,
        stalled: run.stalled,
        finished: run.finished,
        shownIndex: run.shown,
        receivedFrames: run.received,
        queuedFrames: run.frames.length,
        nextFrameTime: run.frames.length ? this.frameTime(run, run.frames[0].index) : null,
        videoEnded: run.videoEnded,
        videoReadPaused: run.video.stdout.isPaused(),
        audioEnded: run.audioEnded,
        videoErrors: run.video.getErrors(),
        audioErrors: run.audio ? run.audio.getErrors() : null
      })
    }
    if (this.ctx) {
      const ts = this.ctx.getOutputTimestamp()
      Object.assign(info, {
        audioState: this.ctx.state,
        audioWanted: this.ctxRunning ? 'running' : 'suspended',
        audioCurrentTime: this.ctx.currentTime,
        audioHeard: this.heard,
        audioBase: run && run.base,
        audioAhead: run && this.audioAhead(run),
        outputTimestamp: { contextTime: ts.contextTime, performanceTime: ts.performanceTime, now: performance.now() },
        outputLatency: this.ctx.outputLatency
      })
    }
    return info
  }

  // ---- Audio ----

  onAudioData (run, chunk) {
    let bytes = chunk
    if (run.leftover) {
      bytes = Buffer.concat([run.leftover, chunk])
      run.leftover = null
    }
    const usable = bytes.length - bytes.length % 8 // 2 channels x 4 bytes
    if (usable < bytes.length) run.leftover = Buffer.from(bytes.subarray(usable))
    if (usable === 0) return

    // (Copied: a Float32Array needs 4-byte alignment, which chunks don't have)
    const samples = new Float32Array(usable / 4)
    new Uint8Array(samples.buffer).set(bytes.subarray(0, usable))
    const length = usable / 8
    const buffer = this.ctx.createBuffer(2, length, this.ctx.sampleRate)
    const left = buffer.getChannelData(0)
    const right = buffer.getChannelData(1)
    for (let i = 0; i < length; i++) {
      left[i] = samples[2 * i]
      right[i] = samples[2 * i + 1]
    }

    if (run.started) {
      this.scheduleAudio(run, buffer)
    } else {
      run.audioPending.push(buffer)
      run.pendingDuration += buffer.duration
    }
    if (this.audioAhead(run) >= AUDIO_AHEAD) run.audio.stdout.pause()
  }

  scheduleAudio (run, buffer) {
    const ctx = this.ctx
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(run.gain)
    const at = Math.max(run.nextAudio, ctx.currentTime)
    // Too late (it ran out before we could stall): what's heard is behind
    // the clock by the gap, so move the clock back with it
    if (at > run.nextAudio) run.base += at - run.nextAudio
    source.start(at)
    run.nextAudio = at + buffer.duration
  }

  // Seconds of audio decoded but not heard yet
  audioAhead (run) {
    if (!run.started) return run.pendingDuration
    return Math.max(0, run.nextAudio - this.ctx.currentTime)
  }

  // What's being heard, in context time: getOutputTimestamp, smoothed with
  // performance.now() (ctx.currentTime moves in steps of ~10 ms)
  audioClock () {
    const ctx = this.ctx
    if (ctx.state === 'running') {
      const ts = ctx.getOutputTimestamp()
      if (ts.contextTime > 0 && ts.performanceTime > 0) {
        const t = ts.contextTime + (performance.now() - ts.performanceTime) / 1000
        this.heard = Math.max(this.heard, Math.min(t, ctx.currentTime))
      }
    }
    return this.heard
  }

  // ---- The clock ----

  // Whether the clock runs: started, not paused, not waiting for data
  applyRunning () {
    const run = this.run
    const running = !!run && run.started && !run.finished && !run.stalled && !this.paused && !this.closed
    if (this.hasAudio) {
      this.ctxRunning = running
      this.syncContext()
    } else if (run) {
      if (running && run.since == null) {
        run.since = performance.now()
      } else if (!running && run.since != null) {
        run.acc += (performance.now() - run.since) / 1000
        run.since = null
      }
    }
  }

  // Resumes or suspends the audio context, one call at a time: a suspend()
  // while a resume() is pending can leave it "running" with its clock stopped
  syncContext () {
    if (this.ctxBusy || this.closed) return
    if ((this.ctx.state === 'running') === this.ctxRunning) return
    this.ctxBusy = true
    const done = () => {
      this.ctxBusy = false
      this.syncContext() // Asked for the other one meanwhile
    }
    const call = this.ctxRunning ? this.ctx.resume() : this.ctx.suspend()
    call.then(done, done)
  }

  // Enough decoded to (re)start the clock without stalling right away
  hasEnoughBuffered (run) {
    const videoNeeded = Math.min(this.maxFrames, Math.ceil(START_VIDEO * this.fps.value))
    const videoOk = run.videoEnded || run.frames.length >= videoNeeded
    const audioOk = run.audioEnded || this.audioAhead(run) >= START_AUDIO
    return videoOk && audioOk
  }

  begin (run) {
    run.started = true
    if (this.hasAudio) {
      run.base = this.ctx.currentTime + 0.05
      run.nextAudio = run.base
      this.heard = Math.max(this.heard, this.ctx.currentTime)
      for (const buffer of run.audioPending) this.scheduleAudio(run, buffer)
      run.audioPending = []
    }
    this.advanceFrames(run, run.start) // The first frame, even when paused
    this.lastDrawAt = performance.now() // (For the warning in tick())
    this.applyRunning()
    if (!this.readyFired) {
      this.readyFired = true
      this.callbacks.onReady()
    }
  }

  tick () {
    const run = this.run
    if (!run || this.closed) return

    // Read more once there's room
    if (run.video && run.frames.length < this.maxFrames) run.video.stdout.resume()
    if (run.audio && this.audioAhead(run) < AUDIO_AHEAD) run.audio.stdout.resume()

    if (!run.started) {
      if (this.hasEnoughBuffered(run)) this.begin(run)
      return
    }
    if (run.finished) return

    const time = this.getTime()
    this.advanceFrames(run, time)

    // The video FFmpeg failed midway: start both again there (once per
    // place, or it would loop on a broken part of the file)
    if (run.videoEndedEarly && run.frames.length === 0 && !this.paused) {
      if (this.recoveredAt == null || Math.abs(this.recoveredAt - time) > 3) {
        this.recoveredAt = time
        console.warn('FramePlayer: starting FFmpeg again at ' + time.toFixed(2) + ' s')
        return this.seek(time)
      }
    }

    // The end: everything shown and heard
    const audioDone = !this.hasAudio || (run.audioEnded && this.ctx.currentTime >= run.nextAudio)
    if (run.videoEnded && run.frames.length === 0 && audioDone) {
      run.finalTime = time
      run.finished = true
      this.applyRunning()
      this.callbacks.onEnded()
      return
    }

    if (this.paused) return

    // Out of decoded audio or video: stop the clock until there's enough again
    if (!run.stalled) {
      const audioLow = this.hasAudio && !run.audioEnded && this.audioAhead(run) < AUDIO_LOW
      const videoLow = !run.videoEnded && run.frames.length === 0 &&
        this.frameTime(run, run.shown + 1) <= time
      if (audioLow || videoLow) {
        run.stalled = true
        this.applyRunning()
        this.callbacks.onStalled()
      }
    } else if (this.hasEnoughBuffered(run)) {
      run.stalled = false
      this.applyRunning()
    }

    // Playing, but the picture doesn't move: say why, in the console
    const now = performance.now()
    if (!run.stalled && now - (this.lastDrawAt || 0) > 1500 && now - (this.lastWarnAt || 0) > 5000) {
      this.lastWarnAt = now
      console.warn('FramePlayer: no new frame for 1.5 s', JSON.stringify(this.describe(), null, 2))
    }

    if (!run.stalled && performance.now() - this.lastTimeUpdate > 250) {
      this.lastTimeUpdate = performance.now()
      this.callbacks.onTimeUpdate()
    }
  }
}

function buildVideoArgs (session, geo, fps, seek) {
  const video = session.info.video
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error']
  if (HWACCEL_CODECS.includes(video.codec)) args.push('-hwaccel', 'auto')
  if (seek > 0) args.push('-ss', seek.toFixed(3))
  args.push('-i', session.input, '-map', '0:v:0', '-an', '-sn', '-dn')
  const filters = []
  if (video.interlaced) filters.push('yadif')
  // Constant frame rate, from 0 (the seek time): frame n is at n / fps
  filters.push(`fps=fps=${fps.str}:start_time=0`)
  filters.push(`scale=${geo.width}:${geo.height}`, 'format=yuv420p')
  args.push('-vf', filters.join(','), '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1')
  return args
}

function buildAudioArgs (session, track, seek, rate, sampleRate) {
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error']
  if (seek > 0) args.push('-ss', seek.toFixed(3))
  args.push('-i', session.input, '-map', `0:a:${track.index}`, '-vn', '-sn', '-dn',
    // Starting at 0 like the video (silence if the audio starts later)
    '-af', 'aresample=async=1:first_pts=0' + tempoFilter(rate),
    '-ac', '2', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1')
  return args
}

// Draws YUV 4:2:0 frames on a canvas with WebGL
class Renderer {
  constructor (canvas, geo) {
    this.canvas = canvas
    this.geo = geo
    canvas.width = geo.displayWidth
    canvas.height = geo.displayHeight
    const gl = this.gl = canvas.getContext('webgl', {
      alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false
    })
    if (!gl) throw new Error('WebGL is not available')

    const program = gl.createProgram()
    gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER))
    gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER))
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program))
    }
    gl.useProgram(program)

    const quad = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const position = gl.getAttribLocation(program, 'position')
    gl.enableVertexAttribArray(position)
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)

    gl.uniformMatrix3fv(gl.getUniformLocation(program, 'yuvToRgb'), false,
      geo.bt709 ? BT709 : BT601)

    // Y, U, V: one-byte-per-pixel textures, the chroma ones half size
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    this.planes = ['planeY', 'planeU', 'planeV'].map((name, i) => {
      const texture = gl.createTexture()
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.uniform1i(gl.getUniformLocation(program, name), i)
      const width = i === 0 ? geo.width : geo.width / 2
      const height = i === 0 ? geo.height : geo.height / 2
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, width, height, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, null)
      return { texture, width, height }
    })
    gl.viewport(0, 0, canvas.width, canvas.height)
  }

  draw (buf) {
    const gl = this.gl
    if (gl.isContextLost()) return
    let offset = 0
    this.planes.forEach((plane, i) => {
      const size = plane.width * plane.height
      gl.activeTexture(gl.TEXTURE0 + i)
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
        gl.LUMINANCE, gl.UNSIGNED_BYTE, buf.subarray(offset, offset + size))
      offset += size
    })
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  destroy () {
    const ext = this.gl.getExtension('WEBGL_lose_context')
    if (ext) ext.loseContext() // Free it now: Chromium allows only so many
  }
}

function compileShader (gl, type, source) {
  const shader = gl.createShader(type)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader))
  return shader
}

const VERTEX_SHADER = `
attribute vec2 position;
varying vec2 uv;
void main () {
  uv = vec2((position.x + 1.0) / 2.0, (1.0 - position.y) / 2.0);
  gl_Position = vec4(position, 0.0, 1.0);
}`

// Limited range ("TV") YUV to RGB
const FRAGMENT_SHADER = `
precision highp float;
varying vec2 uv;
uniform sampler2D planeY;
uniform sampler2D planeU;
uniform sampler2D planeV;
uniform mat3 yuvToRgb;
void main () {
  vec3 yuv = vec3(
    (texture2D(planeY, uv).r - 16.0 / 255.0) * (255.0 / 219.0),
    (texture2D(planeU, uv).r - 128.0 / 255.0) * (255.0 / 224.0),
    (texture2D(planeV, uv).r - 128.0 / 255.0) * (255.0 / 224.0));
  gl_FragColor = vec4(clamp(yuvToRgb * yuv, 0.0, 1.0), 1.0);
}`

// Column-major: the Y, U and V columns
const BT709 = new Float32Array([1, 1, 1, 0, -0.1873, 1.8556, 1.5748, -0.4681, 0])
const BT601 = new Float32Array([1, 1, 1, 0, -0.344136, 1.772, 1.402, -0.714136, 0])
