# IctuSubEdu — Phụ đề Song ngữ & Lồng Tiếng Việt Tự Động trên YouTube (Manifest V3)

**IctuSubEdu** là tiện ích mở rộng trình duyệt (Chrome / Edge / Brave — chuẩn **Manifest V3**) giúp sinh viên và người học tự động **gộp câu phụ đề thông minh**, **dịch tiếng Việt tự nhiên theo ngữ cảnh**, và **lồng tiếng Việt (thuyết minh tự động)** ngay khi xem video học tập trên YouTube — **miễn phí 100% không cần API key**.

## Tính năng nổi bật

- **Gộp câu thông minh (Smart Sentence Merger)**: Khử trùng lặp và gộp các mảnh phụ đề tự động (ASR) rời rạc của YouTube thành câu hoàn chỉnh trước khi dịch.
- **Dịch Tiếng Việt Tự Nhiên Miễn Phí 100%**: Sử dụng chuỗi 4 endpoint dịch miễn phí tự động dự phòng (Zero-config), đồng thời hỗ trợ tùy chọn nâng cao cắm API Key **Google Gemini** hoặc **OpenAI / Groq / DeepSeek / OpenRouter**.
- **🔊 Lồng Tiếng Việt Tự Động & Smart Audio Ducking**:
  - Hỗ trợ **Google Giọng Việt** (hoạt động trên mọi máy tính không cần cài gói giọng Windows), **Giọng Hệ Điều Hành** (Microsoft HoaiMy / NamMinh Natural), và **OpenAI Neural Voice**.
  - Tự động hạ nhỏ tiếng gốc của video YouTube (mặc định `22%`) khi đang thuyết minh tiếng Việt và tự động khôi phục khi hết câu thoại / tạm dừng.
  - Tự động co giãn tốc độ đọc (`preservesPitch`) vừa khít khung thời gian câu nói và tải đón đầu (prefetch) 2–3 câu kế tiếp.
- **Điều khiển 1 chạm trực tiếp trên YouTube Player & Popup**: Hỗ trợ chế độ Song ngữ, Thuần Việt, Chỉ câu gốc, 5 văn phong dịch (*Tự nhiên, Công nghệ, Học thuật, Giải trí, Sát nghĩa*) và Khung Xem Trước trực tiếp.
- **An toàn & Bảo mật Manifest V3**: Chỉ xin duy nhất quyền `storage`, không dùng `innerHTML`/`eval`, có bộ kiểm thử tích hợp tự động.

## Hướng dẫn cài đặt nhanh (Load Unpacked)

1. Tải mã nguồn về máy:
   ```bash
   git clone https://github.com/iolnoin/ICTU-Viet-Sub.git
   ```
2. Mở trình duyệt Chrome / Edge / Brave và truy cập:
   `chrome://extensions/`
3. Bật công tắc **Developer mode (Chế độ dành cho nhà phát triển)** ở góc trên bên phải.
4. Nhấn **Load unpacked (Tải tiện ích đã giải nén)** và chọn thư mục `ICTU-Viet-Sub`.
5. Mở bất kỳ video nào có phụ đề trên `https://www.youtube.com` và trải nghiệm ngay!

## Kiểm thử tự động

Chạy bộ kiểm thử tích hợp toàn hệ thống (yêu cầu Node.js >= 18):

```bash
node tests/e2e-verification.mjs
```
