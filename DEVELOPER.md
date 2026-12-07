# สำหรับผู้พัฒนา

`extension/` เป็นส่วนขยาย Manifest V3 ที่ใช้ ONNX Runtime Web และมีสตูดิโอแยกไฟล์ในเบราว์เซอร์ ดูวิธีใช้งานปกติที่ [README.md](README.md) ส่วน `engine.py`, `hd_engine.py`, `six_engine.py` และ `six_core.py` เป็นตัวประมวลผลท้องถิ่นทางเลือกสำหรับทดลองบน Windows ไม่จำเป็นสำหรับขั้นตอนติดตั้งส่วนขยายแบบปกติ

โมเดลขนาดใหญ่ไม่ได้อยู่ใน Git โหมด HD ดาวน์โหลดเมื่อใช้ครั้งแรก และ 6 แทร็กนำเข้าจากไฟล์ในหน้า Releases ตามคู่มือ โมเดลที่ถูกนำเข้าเก็บไว้ใน IndexedDB บนเครื่องผู้ใช้

ตัวอย่างตรวจสอบโค้ด JavaScript ที่ไม่ต้องดาวน์โหลดโมเดล:

```sh
node test_browser_and_cache.cjs
node test_inline_sync.cjs
node test_audio_transport.js
node test_performance_policy.cjs
node test_pitch_and_key.cjs
node test_fast_worker_cleanup.cjs
```

ทดสอบซิงก์บนเบราว์เซอร์ด้วย `node test_inline_youtube.cjs` และ `node test_sync_browser.cjs` หลังติดตั้ง Playwright และ Chromium สำหรับทดสอบ สามารถตั้ง `KARAOKE_BROWSER_PATH` เป็นพาธเบราว์เซอร์ที่ต้องการใช้

การทดสอบด้วยเพลงอ้างอิง (`test_hd_integration.py`, `test_six_live.py` และ `test_six_model.py`) ต้องมี FFmpeg และตั้ง `KARAOKE_MUSDB_SAMPLE` ให้ชี้ไปที่ไฟล์ตัวอย่าง MUSDB แบบ `.stem.mp4` ที่คุณมีสิทธิ์ใช้

สร้าง ZIP สำหรับ GitHub จาก Windows ด้วย `powershell -File build_store_zip.ps1 -OutputZip dist/karaoke-live.zip -KeepUnpackedKey` เพื่อให้การโหลดซ้ำจากโฟลเดอร์เดิมใช้ ID เดิม สำหรับแพ็กเกจ Store ให้ใช้สคริปต์โดยไม่เปิด `-KeepUnpackedKey` ทดสอบแพ็กเกจด้วย `node test_release_package.cjs dist/karaoke-live.zip` โดยต้องมีไฟล์โมเดล 6 แทร็กอยู่ที่ `.runtime/demucs/htdemucs_6s_core.onnx`

หากใช้บริการ Python ท้องถิ่น ไฟล์ `Start Karaoke HD.cmd` และ `Start Six Stems.cmd` ติดตั้ง dependencies ครั้งแรกและดาวน์โหลดโมเดลตามที่กำหนดในโค้ด การใช้บริการนี้อาจสร้างล็อกการวินิจฉัยใน `logs/` ซึ่งไม่ถูกอัปโหลดเข้า GitHub
