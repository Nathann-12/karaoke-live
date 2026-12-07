# Privacy Policy — Karaoke Live

**Effective Date:** December 2026
**Last Updated:** December 2026

**Karaoke Live — AI Vocal & Stem Mixer** is built with privacy first. All audio separation runs **100% locally on your device**.

### 1. Data Collection
We do **not** collect, store, transmit, sell, or share any personal information, browsing history, audio recordings, analytics, or telemetry to any remote server or third party.

### 2. Local Audio & Video Processing
- **Live Tab Karaoke:** Only when you explicitly click **Start** in the extension popup does the extension capture audio from the currently active tab using Chrome's `tabCapture` API. Audio is processed locally in your browser (WebGPU / WebAssembly via ONNX Runtime Web) or an optional local companion server on `127.0.0.1`. No audio ever leaves your computer.
- **YouTube Video Sync:** On `https://www.youtube.com/*`, the extension optionally delays the video frames inside the page's local memory so picture and separated audio stay synchronized. No YouTube media streams are downloaded or saved to disk.
- **Offline File Studio:** Audio files you select in the local Studio page are decoded and separated strictly inside browser memory. Files are never uploaded anywhere.

### 3. External Network Requests
The extension makes external HTTPS requests to download model weights (such as `UVR-MDX-NET-Inst_HQ_3.onnx` from Hugging Face) on first use, verified via SHA-256 and cached locally in browser IndexedDB. Download hosts may receive ordinary network information such as your IP address.

### 4. Local Storage
- Video sync offset preferences are stored locally in browser storage (`localStorage`).
- Downloaded or imported model weights are stored locally in IndexedDB and can be cleared in Studio or by uninstalling the extension. Models bundled in the GitHub package are read directly from the installed extension folder.
- If you choose to run an optional local companion server, it may write diagnostic metadata such as timestamps, operation status, and mixer settings to a local `logs` folder. It does not log audio samples, video frames, song titles, or URLs.

### 5. Contact
If you have questions about this privacy policy, please contact the developer via [GitHub Issues](https://github.com/Nathann-12/karaoke-live/issues).

### 6. Chrome Web Store Limited Use
Karaoke Live's use of information received from Google APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including its Limited Use requirements.
