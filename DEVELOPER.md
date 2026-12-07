# Developer guide

`extension/` is a Manifest V3 browser extension. Live and Studio use ONNX Runtime Web. The optional Python audio engines run locally on Windows and are unnecessary for browser use.

## Build the complete GitHub ZIP

Run from the repository root on Windows with the verified six-stem core model on disk:

```powershell
powershell -File build_store_zip.ps1 -OutputZip dist/karaoke-live.zip -KeepUnpackedKey -SixModelPath .runtime/demucs/htdemucs_6s_core.onnx
```

The build verifies the six-stem model's SHA-256 and includes its license. `-KeepUnpackedKey` preserves the unpacked extension ID for upgrades. The Fast model is tracked in Git. The six-stem model is included in release ZIPs and omitted from Git history. HD downloads automatically and is cached in IndexedDB. The default Store build omits the six-stem model and removes the unpacked key.

## Test

```sh
node test_fast_key_feed.cjs
node test_pitch_and_key.cjs
node test_browser_and_cache.cjs
node test_model_validation.cjs
node test_inline_sync.cjs
node test_audio_transport.js
```

Install Playwright and its Chromium browser to run `node test_inline_youtube.cjs` and `node test_sync_browser.cjs`. Set `KARAOKE_BROWSER_PATH` to use an installed browser. Run `node test_release_package.cjs dist/karaoke-live.zip` to verify the English UI, bundled six-stem model, and HD download in a fresh profile.

Audio-reference tests (`test_hd_integration.py`, `test_six_live.py`, and `test_six_model.py`) require FFmpeg and `KARAOKE_MUSDB_SAMPLE` pointing to a MUSDB `.stem.mp4` sample you are authorized to use.

## Optional Windows engines

`Start Karaoke HD.cmd` and `Start Six Stems.cmd` set up their Python dependencies and models on first run. Use engine code from the same release as the extension. The engines may write local diagnostic logs under `logs/`. They do not upload logs or media.
