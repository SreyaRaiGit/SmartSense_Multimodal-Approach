"""
routers/transcribe.py — POST /transcribe

Transcribes a WAV audio file using Groq's Whisper API.
Called by the frontend on mobile Chrome after recording stops,
because SpeechRecognition silently fails on mobile networks.

Desktop browsers use SpeechRecognition directly and never call this endpoint.

No auth required — rate limited by IP (same as /analyze).
"""

import logging
import tempfile
import os
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile

from ..config import GROQ_API_KEY, MAX_AUDIO_BYTES
from ..dependencies import check_rate_limit

log = logging.getLogger("smartsense.transcribe")

router = APIRouter(tags=["transcription"])


@router.post("/transcribe")
async def transcribe(
    audio: UploadFile = File(..., description="WAV file to transcribe"),
    _:     None       = Depends(check_rate_limit),
):
    """
    Transcribes audio using Groq Whisper (whisper-large-v3).

    Called exclusively by mobile Chrome clients after recording stops.
    Desktop clients use the browser's SpeechRecognition API instead.

    Returns:
        { "transcript": "the transcribed text here" }

    If GROQ_API_KEY is not set, returns HTTP 503 with a clear message
    so the frontend can fall back to the manual text input.
    """
    # ── Guard: API key must be configured ────────────────────────────────────
    if not GROQ_API_KEY:
        raise HTTPException(
            status_code=503,
            detail=(
                "Whisper transcription is not configured. "
                "Add GROQ_API_KEY to your .env file. "
                "Get a free key at console.groq.com"
            ),
        )

    # ── Guard: file size ──────────────────────────────────────────────────────
    wav_bytes = await audio.read()
    if not wav_bytes:
        raise HTTPException(422, "Audio file is empty.")
    if len(wav_bytes) > MAX_AUDIO_BYTES:
        raise HTTPException(
            422,
            f"Audio file too large ({len(wav_bytes)} bytes). "
            f"Maximum is {MAX_AUDIO_BYTES // (1024*1024)} MB."
        )

    log.info("Transcribing %d bytes via Groq Whisper", len(wav_bytes))

    # ── Write to temp file and send to Groq ──────────────────────────────────
    # Groq's Python client accepts a file-like object or a (filename, bytes) tuple.
    # We use a temp file so the filename extension (.wav) is correct.
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp.write(wav_bytes)
            tmp_path = tmp.name

        from groq import Groq  # imported here to avoid hard dependency at startup
        client = Groq(api_key=GROQ_API_KEY)

        with open(tmp_path, "rb") as f:
            result = client.audio.transcriptions.create(
                file=("recording.wav", f.read()),
                model="whisper-large-v3",
                language="en",
                response_format="text",  # plain string, no timestamps
            )

        # response_format="text" returns a raw string, not a dict
        transcript = result.strip() if isinstance(result, str) else result.text.strip()

        log.info("Whisper transcript (%d chars): %.80s…", len(transcript), transcript)
        return {"transcript": transcript}

    except HTTPException:
        raise   # re-raise our own validation errors unchanged

    except Exception as exc:
        log.error("Groq Whisper failed: %s", exc, exc_info=True)
        raise HTTPException(
            status_code=502,
            detail=f"Transcription failed: {exc}",
        )

    finally:
        # Always clean up the temp file
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)
