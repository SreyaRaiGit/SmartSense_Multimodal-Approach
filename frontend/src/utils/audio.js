/**
 * audio.js — Browser audio recording and WAV conversion.
 *
 * Fix applied for mobile Chrome:
 *   getUserMedia() must be called BEFORE SpeechRecognition.start().
 *   On mobile Chrome, if recognition grabs the mic first, getUserMedia
 *   fails silently — no audio chunks recorded, no WAV, no transcript.
 *
 * New order in start():
 *   1. getUserMedia()        → acquires mic, gets stream
 *   2. MediaRecorder(stream) → records audio from that stream
 *   3. recognition.start()  → starts speech-to-text after mic is ready
 */

export function isMobileChrome() {
  const ua = navigator.userAgent
  // True for Chrome on Android and Chrome on iOS
  // Excludes desktop Chrome (no "Mobile" in UA) and Samsung Browser
  return /Chrome/i.test(ua) && /Mobile|Android/i.test(ua) && !/SamsungBrowser/i.test(ua)
}

// ── WAV encoder ─────────────────────────────────────────────────────────────

function audioBufferToWavBlob(buffer) {
  const numChannels    = 1
  const sampleRate     = buffer.sampleRate
  const samples        = buffer.getChannelData(0)
  const numSamples     = samples.length
  const bitsPerSample  = 16
  const bytesPerSample = 2
  const dataSize       = numSamples * bytesPerSample

  const wavBuffer = new ArrayBuffer(44 + dataSize)
  const view      = new DataView(wavBuffer)

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++)
      view.setUint8(offset + i, str.charCodeAt(i))
  }

  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true)
  view.setUint16(32, numChannels * bytesPerSample, true)
  view.setUint16(34, bitsPerSample, true)
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true)
    offset += 2
  }

  return new Blob([wavBuffer], { type: 'audio/wav' })
}

// ── Recorder factory ─────────────────────────────────────────────────────────

export function createRecorder({ onTranscriptUpdate, onStateChange, onError }) {
  let recognition     = null
  let mediaRecorder   = null
  let audioChunks     = []
  let isListening     = false
  let fullTranscript  = ''
  let capturedWavBlob = null

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition
  const useMobile  = isMobileChrome()  // true = skip SpeechRecognition, use Whisper instead

  function initRecognition() {
    if (!SR) {
      onError('Voice mode requires Chrome or Edge (SpeechRecognition API)')
      return false
    }
    recognition = new SR()
    recognition.continuous     = true
    recognition.interimResults = true
    recognition.lang           = 'en-US'

    recognition.onresult = (event) => {
      let finalText = '', interimText = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const t = event.results[i][0].transcript
        event.results[i].isFinal ? (finalText += t + ' ') : (interimText += t)
      }
      fullTranscript += finalText
      onTranscriptUpdate((fullTranscript + interimText).trim())
    }

    recognition.onerror = (e) => {
      console.warn('SpeechRecognition error:', e.error)
      if (e.error === 'not-allowed') {
        onError('Microphone permission denied')
      }
      // Do NOT set isListening = false or call onStateChange here —
      // audio recording continues even if speech recognition errors
    }

    recognition.onend = () => {
      // Small delay prevents rapid start/stop loop on mobile Chrome
      // which causes recognition to silently abort
      if (isListening) {
        setTimeout(() => {
          if (isListening) {
            try { recognition.start() } catch { /* already starting */ }
          }
        }, 100)
      }
    }

    return true
  }

  // ── Public API ────────────────────────────────────────────────────────────

  async function start() {
    fullTranscript  = ''
    audioChunks     = []
    capturedWavBlob = null
    isListening     = true
    onStateChange('listening')
    onTranscriptUpdate('')

    if (!useMobile) {
      if (!recognition) initRecognition()
        if (recognition) {
          try { recognition.start() } catch { /* ignore */ }
        }
    }


    // ── Step 1: Get mic stream FIRST ─────────────────────────────────────────
    // This is the critical fix for mobile Chrome. If SpeechRecognition.start()
    // runs before getUserMedia, it claims the mic exclusively and getUserMedia
    // either fails or returns a stream that MediaRecorder can't use.
    // Result: no audio chunks → no WAV → transcript never updates.
    let stream = null
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      isListening = false
      onStateChange('idle')
      console.error('[audio] getUserMedia failed:', err.name, err.message)
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        onError('Microphone permission denied — tap Allow when the browser asks')
      } else if (err.name === 'NotFoundError') {
        onError('No microphone found on this device')
      } else if (err.name === 'SecurityError') {
        onError('Microphone requires HTTPS — open the app over https://')
      } else {
        onError('Microphone unavailable — text-only analysis will run')
      }
      return   // abort entirely — don't start recognition without a stream
    }

    // ── Step 2: Start MediaRecorder on the acquired stream ───────────────────
    try {
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm'
 
      mediaRecorder = new MediaRecorder(stream, { mimeType })
      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) audioChunks.push(e.data)
      }
      mediaRecorder.start(100)
      console.log('[audio] MediaRecorder started:', mediaRecorder.mimeType, useMobile ? '(mobile — Whisper mode)' : '(desktop — SpeechRecognition mode)')
    } catch (err) {
      console.warn('[audio] MediaRecorder failed:', err)
      mediaRecorder = null
    }

    // ── Step 3: Start SpeechRecognition AFTER mic stream is established ───────
  }

  async function stop() {
    isListening = false
    try { recognition?.stop() } catch { /* ignore */ }

    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
      onStateChange('done')
      return
    }

    await new Promise((resolve) => {
      mediaRecorder.onstop = async () => {
        mediaRecorder.stream.getTracks().forEach((t) => t.stop())

        if (audioChunks.length === 0) {
          console.warn('[audio] No audio chunks recorded')
          onStateChange('done')
          resolve()
          return
        }

        const webmBlob = new Blob(audioChunks, { type: mediaRecorder.mimeType })
        try {
          const arrayBuffer = await webmBlob.arrayBuffer()
          const audioCtx    = new AudioContext({ sampleRate: 22050 })
          const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
          capturedWavBlob   = audioBufferToWavBlob(audioBuffer)
          await audioCtx.close()
          console.log('[audio] WAV ready:', capturedWavBlob.size, 'bytes at', audioBuffer.sampleRate, 'Hz')
        } catch (err) {
          console.warn('[audio] WAV conversion failed:', err)
          capturedWavBlob = null
          onError('Audio conversion failed — text-only analysis will run')
        }

        onStateChange('done')
        resolve()
      }
      mediaRecorder.stop()
    })
  }

  function setTranscript(text) {
    fullTranscript = text
    onTranscriptUpdate(text)
  }

  function getResult() {
    return {
      transcript: fullTranscript.trim(),
      wavBlob:    capturedWavBlob,
      usedWhisper:   useMobile,
    }
  }

  function reset() {
    isListening = false
    try { recognition?.abort() } catch { /* ignore */ }
    try {
      if (mediaRecorder?.state !== 'inactive') mediaRecorder?.stop()
    } catch { /* ignore */ }
    audioChunks     = []
    fullTranscript  = ''
    capturedWavBlob = null
    onStateChange('idle')
    onTranscriptUpdate('')
  }

  return { start, stop, setTranscript, getResult, reset, isSupported: !!SR, isMobile: useMobile }
}