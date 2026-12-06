# QR Bank — Tạo mã VietQR thanh toán (Thành Phát PC)

App tạo mã VietQR MB Bank cho khách quét thanh toán tại cửa hàng, nhận
thông báo tiền về realtime qua webhook từ điện thoại, hiển thị màn hình
phụ cho khách.

## Chạy

```bash
cp .env.example .env
# Mở .env và đổi WEBHOOK_TOKEN + ADMIN_PIN thành giá trị mới của bạn
docker compose up -d --build
```

Mở `http://localhost:8085` (trang tạo QR) và `http://localhost:8085/display`
(màn hình phụ cho khách quét).

Không dùng Docker:

```bash
npm install
WEBHOOK_TOKEN=... ADMIN_PIN=... node server.js
```

Server chạy port 80 trong container, `GET /api/health` để kiểm tra.

## Cấu hình (biến môi trường)

| Biến | Bắt buộc | Ghi chú |
| --- | --- | --- |
| `WEBHOOK_TOKEN` | Có | Token cho `POST /api/bank-webhook`, gửi qua header `x-webhook-token` |
| `ADMIN_PIN` | Có | PIN cho các thao tác sửa/xóa trên trang quản trị |
| `BANK_ACC` | Không | Số tài khoản nhận tiền, mặc định tài khoản MB Bank của shop |
| `BANK_CODE` | Không | Mã ngân hàng, mặc định `MBBank` |
| `BANK_HOLDER` | Không | Tên chủ tài khoản in trên mã QR |

## Bảo mật — đọc kỹ

- **Chỉ chạy trong mạng nội bộ / sau reverse proxy có HTTPS.** App không
  có đăng nhập tài khoản, PIN admin chỉ khóa các thao tác sửa/xóa.
- `history.json` và `transactions.json` chứa dữ liệu giao dịch thật và đã
  được đưa vào `.gitignore` — **không commit chúng**, nhất là khi repo
  public. Server chỉ cho tải `index.html`, `display.html`, `logo.png`;
  truy cập trực tiếp `/transactions.json`, `/history.json`, `/server.js`
  sẽ bị chặn (404).
- Token và PIN **không còn giá trị mặc định trong code**. Nếu bạn từng
  dùng giá trị mặc định cũ, hãy **đổi cả hai ngay**, vì chúng đã từng
  nằm trong lịch sử git của repo public. Chỉ xóa file ở commit mới
  không xóa được lịch sử cũ — để xóa hẳn, hãy chuyển repo sang Private
  hoặc purge lịch sử git (vd: `git filter-repo`) rồi force-push.
- Webhook MB Bank: điện thoại gửi thông báo tới
  `POST /api/bank-webhook` kèm token. Server chỉ ghi nhận giao dịch
  cộng tiền, chống trùng trong 2 phút, tối đa 200 giao dịch gần nhất.

## Tính năng

- Tạo mã VietQR theo số tiền + nội dung, mẫu nội dung và tiền tố nhanh.
- Màn hình phụ `/display`: tự cập nhật QR, hiện “Đã thanh toán thành
  công”, kêu ding và tự ẩn sau 15 giây khi tiền về khớp số tiền/nội dung.
- Lịch sử nhận tiền realtime (SSE): tổng hôm nay, tổng tháng này, tổng
  theo bộ lọc, tìm kiếm, lọc theo ngày, xuất CSV, in mã QR.
- PIN admin lưu tạm trong phiên trình duyệt cho các thao tác sửa/xóa.
