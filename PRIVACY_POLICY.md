# Privacy Policy — Karaoke Live (คาราโอเกะสด)

**Effective Date:** December 2026
**Last Updated:** December 2026

---

## ภาษาไทย (สรุปนโยบายความเป็นส่วนตัว)

ส่วนขยาย **Karaoke Live — AI Vocal & Stem Mixer (คาราโอเกะสด)** ให้ความสำคัญกับความเป็นส่วนตัวของผู้ใช้งานสูงสุด โดยออกแบบให้การประมวลผลทั้งหมดเกิดขึ้น **บนเครื่องของผู้ใช้ 100%**

1. **ข้อมูลส่วนบุคคล**: ส่วนขยายไม่ได้ออกแบบมาเพื่อรวบรวม ส่งออก หรือขายข้อมูลส่วนตัว ประวัติการเข้าชมเว็บไซต์ หรือข้อมูลบัญชีไปยังผู้พัฒนา
2. **เสียงและวิดีโอไม่ออกจากเครื่องของคุณ**:
   - เมื่อคุณกดปุ่ม "เริ่มคาราโอเกะ" ส่วนขยายจะรับสัญญาณเสียงจากแท็บที่คุณเลือกด้วย API มาตรฐานของเบราว์เซอร์ (`chrome.tabCapture`) เพื่อนำไปแยกเสียงร้อง/เครื่องดนตรีด้วยโมเดล AI บนเครื่องของคุณเองเท่านั้น (ผ่าน WebGPU / WebAssembly ในเบราว์เซอร์ หรือโปรแกรมท้องถิ่นบน `127.0.0.1` หากคุณเปิดไว้)
   - เมื่อคุณใช้หน้า "แยกเสียงจากไฟล์เพลง" ไฟล์เพลงของคุณจะถูกถอดรหัสและแยกเสียงในหน่วยความจำของเบราว์เซอร์เท่านั้น ไม่มีการอัปโหลดไฟล์ไปยังเซิร์ฟเวอร์ใด ๆ
3. **การเชื่อมต่ออินเทอร์เน็ตเพียงกรณีเดียว**:
   - ส่วนขยายดาวน์โหลดไฟล์โมเดล AI สาธารณะ (`UVR-MDX-NET-Inst_HQ_3.onnx`) จาก Hugging Face ในการใช้งานครั้งแรก และจัดเก็บลงแคชในเบราว์เซอร์ของคุณ (IndexedDB) ผู้ให้บริการดาวน์โหลดอาจได้รับข้อมูลเครือข่ายตามปกติ เช่น IP address
4. **การบันทึกค่าท้องถิ่น**:
   - ค่าปรับเวลาซิงก์ภาพบน YouTube จะถูกเก็บไว้เฉพาะใน `localStorage` ของเบราว์เซอร์คุณ และแคชโมเดลเก็บใน IndexedDB ซึ่งคุณสามารถกดล้างได้ทุกเมื่อ
   - หากเลือกใช้โปรแกรมประมวลผลท้องถิ่นเพิ่มเติม โปรแกรมนั้นอาจสร้างล็อกการวินิจฉัยในโฟลเดอร์ `logs` บนเครื่อง เช่น เวลา สถานะการทำงาน และค่ามิกเซอร์ โดยไม่บันทึกตัวอย่างเสียง ภาพ ชื่อเพลง หรือ URL
5. **ไม่ดาวน์โหลดเนื้อหา YouTube**:
   - ส่วนขยายไม่ดาวน์โหลด บันทึก หรือจัดเก็บไฟล์วิดีโอ/เสียงจาก YouTube ลงดิสก์ แคชกรอย้อนหลังของโหมดสดอยู่ในหน่วยความจำชั่วคราว (RAM) เท่านั้น และจะถูกลบอัตโนมัติทันทีที่หยุดใช้งานหรือเปลี่ยนวิดีโอ

---

## English Privacy Policy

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
- Downloaded/imported AI model weights are stored locally in IndexedDB and can be cleared at any time from the Studio page footer or by uninstalling the extension.
- If you choose to run an optional local companion server, it may write diagnostic metadata such as timestamps, operation status, and mixer settings to a local `logs` folder. It does not log audio samples, video frames, song titles, or URLs.

### 5. Contact
If you have questions about this privacy policy, please contact the developer via [GitHub Issues](https://github.com/Nathann-12/karaoke-live/issues).

### 6. Chrome Web Store Limited Use
Karaoke Live's use of information received from Google APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including its Limited Use requirements.
