# Taste (Continuously Learned by [CommandCode][cmd])

[cmd]: https://commandcode.ai/

# tts
- Use Kokoro-82M for TTS (keep existing Kokoro model, strip out Whisper STT). Confidence: 0.70
- Use browser Web Speech API (`webkitSpeechRecognition`) for STT instead of server-based Whisper. Confidence: 0.70
- TTS server runs on port 8881 (avoid conflicts with old Kokoro on port 8880). Confidence: 0.70

# voice
- State machine for speaking→listening transitions should be self-contained in VoiceEngine (not dependent on island UI). Confidence: 0.70
- Send full text to TTS on `done` event instead of sentence-split streaming per text_delta (avoids pauses between sentences). Confidence: 0.70

# workflow
- Before implementing changes, do thorough codebase exploration — read all relevant files and understand full data flow. Confidence: 0.85
- Identify bugs with specific root causes and fixes before writing any code. Confidence: 0.85
- Use phased, atomic implementation with todo tracking for complex changes. Confidence: 0.85
- Verify with full test suite after every phase — TypeScript compilation + all tests must pass before declaring done. Confidence: 0.85

