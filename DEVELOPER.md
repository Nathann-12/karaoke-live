# สำหรับผู้พัฒนา

`extension/` เป็นส่วนขยาย Manifest V3 ที่ใช้ ONNX Runtime Web และมีสตูดิโอแยกไฟล์ในเบราว์เซอร์ ดูวิธีใช้งานปกติที่ [README.md](README.md) ส่วน `engine.py`, `hd_engine.py`, `six_engine.py` และ `six_core.py` เป็นตัวประมวลผลท้องถิ่นทางเลือกสำหรับทดลองบน Windows ไม่จำเป็นสำหรับขั้นตอนติดตั้งส่วนขยายแบบปกติ

โมเดลขนาดใหญ่ไม่ได้อยู่ใน Git โหมด HD ดาวน์โหลดเมื่อใช้ครั้งแรก และ 6 แทร็กนำเข้าจากไฟล์ในหน้า Releases ตามคู่มือ โมเดลที่ถูกนำเข้าเก็บไว้ใน IndexedDB บนเครื่องผู้ใช้

ตัวอย่างตรวจสอบโค้ด JavaScript ที่ไม่ต้องดาวน์โหลดโมเดล:

```sh
node test_browser_and_cache.cjs
node test_inline_sync.cjs
node test_audio_transport.js
node test_performance_policy.cjs
```

หากใช้บริการ Python ท้องถิ่น ไฟล์ `Start Karaoke HD.cmd` และ `Start Six Stems.cmd` ติดตั้ง dependencies ครั้งแรกและดาวน์โหลดโมเดลตามที่กำหนดในโค้ด การใช้บริการนี้อาจสร้างล็อกการวินิจฉัยใน `logs/` ซึ่งไม่ถูกอัปโหลดเข้า GitHub
