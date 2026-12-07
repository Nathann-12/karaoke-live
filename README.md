# Karaoke Live

Reduce vocals on YouTube, mix individual instruments, or separate local music files. Audio processing runs on your device in Chrome or Edge.

**[Download the complete Windows and macOS ZIP](https://github.com/Nathann-12/karaoke-live/releases/download/v1.0.7/karaoke-live.zip)** · [Release notes](https://github.com/Nathann-12/karaoke-live/releases/tag/v1.0.7)

The ZIP includes the extension and the Fast and 6 Stems models. HD Karaoke downloads its model automatically on first use. You don't need a separate model file or a manual import.

## Requirements

- Desktop Chrome or Edge 116 or newer on Windows or macOS. Tested on Windows. macOS has not been verified on hardware. Safari and mobile browsers are unsupported.
- Internet access for YouTube and the first HD model download. Allow at least 300 MB of disk space for the ZIP, extracted files, and HD cache.
- Separation speed varies by device. If HD or 6 Stems falls behind, use Fast or separate a file in Studio.

## วิธีติดตั้ง

1. กด **Download the complete Windows and macOS ZIP** ด้านบน แล้วดาวน์โหลด `karaoke-live.zip` ไม่ต้องโหลดไฟล์โมเดลแยก
2. แตกไฟล์ ZIP ให้ครบ บน Windows ให้คลิกขวาแล้วเลือก **Extract All…** บน Mac ให้ดับเบิลคลิกไฟล์ใน Finder
3. เปิด Chrome แล้วพิมพ์ `chrome://extensions` หรือเปิด Edge แล้วพิมพ์ `edge://extensions` ในช่องที่อยู่
4. เปิด **Developer mode** กด **Load unpacked** แล้วเลือกโฟลเดอร์ที่แตกไฟล์ ซึ่งต้องมี `manifest.json` อยู่ข้างใน
5. กดไอคอนจิ๊กซอว์ข้างช่องที่อยู่ แล้วปักหมุด **Karaoke Live** เพื่อให้เปิดใช้ง่ายขึ้น

เก็บโฟลเดอร์ที่แตกไฟล์ไว้ที่เดิม เพราะเบราว์เซอร์อ่านส่วนขยายจากโฟลเดอร์นี้โดยตรง ติดตั้งเสร็จแล้วเปิด YouTube และกดไอคอน Karaoke Live ได้เลย ไม่ต้องเปิด Terminal หรือรันคำสั่ง

### วิธีอัปเดต

1. ดาวน์โหลด ZIP ใหม่ แตกไฟล์ แล้วคัดลอกไฟล์และโฟลเดอร์ทั้งหมดไปทับในโฟลเดอร์เดิมที่ติดตั้งอยู่ ให้ `manifest.json` อยู่ตำแหน่งเดิม
2. เปิดหน้าส่วนขยาย กด **Reload** ที่การ์ด Karaoke Live แล้วตรวจว่าขึ้น **1.0.7**
3. รีเฟรช YouTube แล้วกด **Start Karaoke** อีกครั้ง วิธีนี้เก็บ ID ของส่วนขยายไว้ และปกติใช้แคช HD เดิมต่อได้

## Choose a mode

| Mode | What you get | First use |
| --- | --- | --- |
| **Fast** | Low-delay mixing for vocals, drums, bass, and other instruments | Model included. The weights are licensed for non-commercial use. |
| **HD Karaoke** | Separate vocals and instrumental accompaniment | Automatically downloads and caches about 64 MB from Hugging Face. |
| **6 Stems** | Vocals, drums, bass, guitar, piano/keys, and other instruments | Model included. Uses more memory and processing time. |

## Live karaoke on YouTube

1. Play a song on YouTube and open the **Karaoke Live** popup.
2. Choose a mode. For **HD Karaoke** or **6 Stems**, enable **Sync YouTube video** if you want the picture delayed to match the processed audio.
3. Select **Start Karaoke**. Wait for the model to load.
4. Select **Karaoke** or turn **Vocals** down. Use the other sliders where available. **Original mix** restores the original balances.
5. Once the key appears, use the transpose **−** and **+** buttons to shift by a semitone. Click the value between them to reset.
6. Use **−** on the video overlay if the picture is late and **+** if it is early. Click the delay value to reset the manual offset.
7. Select **Stop Karaoke** to return to normal playback.

Key detection is an estimate, and separation quality varies by song. Video sync aligns playback by delaying the picture.

## Separate files in Studio

1. Open the popup and select **Open Studio**.
2. Choose **HD Karaoke** or **6 Stems**. Drop a file or browse for one. Studio accepts MP3, WAV, FLAC, M4A, and compatible MP4 files up to 15 minutes.
3. Select **Separate**. When it finishes, play, seek, mute or solo stems, set an A–B loop, or change the key.
4. Select **Export WAV** to save the current mix and transposition locally.

## Troubleshooting

| Issue | What to try |
| --- | --- |
| Extension is missing or shows an old version | Check the folder and version on the browser's Extensions page. Reload the extension and refresh YouTube. |
| Studio asks for a six-stem model | Use the release asset `karaoke-live.zip` instead of GitHub's generated source archive. Extract the entire ZIP, including `models/six`, and reload. |
| HD model download fails | Check your connection and access to Hugging Face, then try again. Fast and 6 Stems come with the ZIP. |
| Live audio cuts out or returns to the original mix | Close other heavy apps, try Fast, or use Studio. |
| Picture and sound still differ | Use HD or 6 Stems, enable video sync, and adjust the overlay. Wait for buffering after a seek. |
| No audio after stopping | Reload YouTube and check the tab mute setting and player volume. |

See the [developer guide](DEVELOPER.md) for the optional Windows audio engines, the [privacy policy](PRIVACY_POLICY.md) for data handling, and the [third-party notices](THIRD_PARTY_NOTICES.md) for model and software licenses.
