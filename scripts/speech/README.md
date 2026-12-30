# Asset Studio voice runtime

The Voice screen uses Qwen3-TTS 1.7B VoiceDesign. It accepts a line and free-text delivery instructions and returns dry mono PCM WAV files at 24 kHz. Structured API requests can ask for 48 kHz using the isolated environment’s existing torchaudio resampler. Each take uses a different seed. VoiceDesign can vary the character across lines, and the Voice screen does not save character identities.

On the Windows ComfyUI host, prepare `%LOCALAPPDATA%\AssetStudioSpeech` with these private files:

- `venv` is a separate Python 3.13 environment with PyTorch 2.9.1 + CUDA 12.8, torchaudio 2.9.1, qwen-tts 0.1.1 and SoundFile 0.13.1. Keep the existing ComfyUI environment separate.
- `qwen-voice-design` is the [Apache-2.0 checkpoint at revision `5ecdb67327fd37bb2e042aab12ff7391903235d3`](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/tree/5ecdb67327fd37bb2e042aab12ff7391903235d3). Include the speech tokenizer and a `revision.txt` containing the full revision.
- `runtime-ready` is an empty marker created after an isolated worker smoke test passes. Remove the marker to disable new take submissions.

Use the isolated Python to run `python voice_node/worker.py <job.json> <checkpoint-directory> <output.wav>`. The legacy job JSON has `text`, `direction`, `seed` and `revision`. Structured jobs carry `protocol: 2` and a `design` object alongside the text, seed and revision. Use a synthetic line for this check, with the GPU reserved for the rehearsal.

Copy `voice_node` to ComfyUI's configured custom nodes directory with the name `asset_studio_voice`. Restart ComfyUI when the queue is empty. Check that `/asset-studio/voice-ready` reports `ready: true`, `protocol: 2` and the pinned checkpoint revision and `/object_info/AssetStudioVoiceDesign` advertises the node. Generate a test take through Asset Studio. Verify an existing 3D job can still complete on the shared queue.

To disable speech, remove the readiness marker after the queue drains. To remove the node, remove its own directory and restart ComfyUI with an idle queue. The private speech runtime directory can then be removed independently. Published WAVs are stored with Asset Studio jobs in the app data volume.
