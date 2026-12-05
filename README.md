# Muse AI × GPMLogin MCP Login Tool (`muse-gpm-login`)

Bộ script quản lý profile GPMLogin qua MCP, tự động mở trình duyệt qua CDP (Playwright), hỗ trợ lấy mã 2FA TOTP (tính cục bộ chuẩn RFC 6238 khớp `2fa.live`, hoặc lấy trực tiếp từ `https://2fa.live/tok/<secret>`), đăng nhập `https://muse.ai`, sao lưu cookie JSON (được `.gitignore`), rồi khoá phiên bằng X25519 + AES-256-GCM và gửi về **trang quản trị Deti** (`/api/bridge/session-key` → `/api/bridge/session`, mặc định `http://127.0.0.1:7979`) theo đúng chuẩn **Deti Bridge**.

## Chuẩn bị

1. Mở **GPMLogin Global v5.1+**, bật **MCP API** (`http://127.0.0.1:9495/mcp`) và **tải lõi trình duyệt Chromium** (vd `158.0.8127.37`) trong GPMLogin.
2. Mở **Deti** (trang quản trị chạy mặc định tại `http://127.0.0.1:7979`; nếu đổi cổng thì truyền `--deti-url http://127.0.0.1:<cổng>` hoặc đặt biến môi trường `DETI_URL` / `DETI_WEB_PORT`).
3. Nếu clone repo độc lập, clone kèm [`opendeti/deti-bridge-extension`](https://github.com/opendeti/deti-bridge-extension) nằm cạnh thư mục này (`../deti-bridge-extension`, hoặc trỏ biến môi trường `DETI_BRIDGE_DIR`).
4. Cài phụ thuộc trong thư mục này (yêu cầu Node.js `>=20`, khuyến nghị `>=22`):
   ```powershell
   npm install
   ```
5. Đặt danh sách tài khoản trong `accounts.txt` (đã có trong `.gitignore`, không bao giờ commit):
   ```
   email|password|totp_secret|
   ```
   *(Có thể bổ sung cột thứ 4 cho proxy riêng và cột thứ 5 cho `accountId` tuỳ chọn.)*

## Các lệnh chính

- **Kiểm tra GPMLogin MCP, danh sách profile `muse-*` và cổng Deti Admin Bridge (`http://127.0.0.1:7979`):**
  ```powershell
  npm run status
  # Hoặc chỉ định cổng Deti khác:
  node src/cli.mjs status --deti-url http://127.0.0.1:8080
  ```
- **Đồng bộ / tạo nhóm `Muse AI` và toàn bộ profile trong `accounts.txt`:**
  ```powershell
  npm run sync-profiles
  # Hoặc gắn proxy cho các profile:
  node src/cli.mjs sync-profiles --proxy "host:port:user:pass"
  ```
- **Xem nhanh mã 2FA 6 số của một tài khoản:**
  ```powershell
  node src/cli.mjs totp user1
  # Hoặc lấy trực tiếp qua 2fa.live:
  node src/cli.mjs totp user1 --totp-source 2fa-live
  ```
- **Chạy đăng nhập và nạp phiên vào quản trị Deti (hỗ trợ đa luồng song song):**
  ```powershell
  # Chạy 1 tài khoản chỉ định:
  node src/cli.mjs login --account user1

  # Chạy song song toàn bộ accounts.txt với 4 luồng (tự xếp lưới cửa sổ & tuần tự hoá nạp Deti Bridge):
  npm run login:all
  # hoặc chỉ định danh sách tài khoản + chế độ nạp + địa chỉ Deti:
  node src/cli.mjs login --accounts acc1,acc2,acc3,acc4 --concurrency 4 --step-delay 1500 --stagger-ms 2000 --transfer-mode auto --deti-url http://127.0.0.1:7979
  ```
  - `--transfer-mode`:
    - `auto` *(mặc định)*: ưu tiên niêm phong X25519/AES-256-GCM và gửi thẳng tới `POST /api/bridge/session` của Deti Admin; tự dự phòng sang popup extension `deti-bridge-extension` nếu API cục bộ chưa kết nối được.
    - `api`: chỉ dùng API `/api/bridge/session-key` + `/api/bridge/session`.
    - `extension`: chỉ thao tác qua popup `deti-bridge-extension` đã nạp trong trình duyệt GPMLogin.
  - Có sẵn **delay ngẫu nhiên tự nhiên** giữa các bước điền/bấm (`--step-delay`, mặc định `1500ms` ±35%) và giãn cách giữa các luồng mở profile song song (`--stagger-ms`, mặc định `2000ms` ±20%) để tránh thao tác quá nhanh.
  - Tự động điền email (tự bấm **`Dùng điện thoại hoặc email`** nếu có thẻ tài khoản lưu sẵn) → chuyển từ OTP email sang **`Dùng mật khẩu`** → nhập mật khẩu → chọn **`AuthApp1` (Ứng dụng xác thực)** → nhập mã 2FA 6 số → sao lưu cookie vào `output/<accountId>.cookies.json` và nạp về **Deti Admin**.
  - Lưu ý từ Deti Bridge: khi nạp vào quản trị Deti, phiên được gắn vào tài khoản **Muse AI** đang chờ trên trang quản trị (nếu bạn vừa bấm «Kết nối» ở đó), nếu không thì vào tài khoản mặc định của nguồn hoặc tạo mới.
  - Nếu gặp CAPTCHA hoặc bước xác minh danh tính, script **không vượt CAPTCHA** mà tạm dừng và giữ nguyên cửa sổ GPMLogin đang mở (mặc định tối đa `180s`, chỉnh qua `--human-timeout`) để bạn hoàn tất trực tiếp trên trình duyệt.

- **Đẩy lại cookie đã sao lưu từ `output/*.cookies.json` lên quản trị Deti (không cần mở trình duyệt đăng nhập lại):**
  ```powershell
  # Đẩy 1 tài khoản:
  npm run push -- --account user1

  # Hoặc đẩy nhiều tài khoản (có giãn cách giữa các lần gửi để tránh chạm giới hạn tốc độ):
  node src/cli.mjs push --accounts user1,user2 --delay-ms 2000
  ```

## Kiểm thử đơn vị

```powershell
npm test
```

## Google Flow: nhiều tài khoản Google (`flow-attach`)

Google không nhận phiên chép sang trình duyệt khác nữa (từ 12/2026 phiên gắn với trình duyệt đã đăng nhập), nên Flow không dùng
cách đẩy cookie như Muse. Lệnh này đăng nhập Google **ngay trong profile GPM**, để profile **mở**, rồi giao trình duyệt đó cho Deti
(`POST /api/bridge/browser`): Deti điều khiển chính trình duyệt GPM qua cổng gỡ lỗi trên máy này, phiên không rời trình duyệt.

1. Ghi tài khoản vào `google-accounts.txt` (đã `.gitignore`), cùng định dạng `email|password|totp_secret|[proxy]|[accountId]`.
2. Chạy:
   ```powershell
   npm run flow-attach -- --all --concurrency 3
   ```
   Mỗi tài khoản có profile `flow-<accountId>` trong nhóm GPM «Google Flow». Gặp CAPTCHA / xác minh điện thoại thì công cụ dừng
   chờ anh làm trong cửa sổ (không vượt CAPTCHA).
3. **Để các profile mở** trong lúc Deti tạo ảnh / video. Tắt GPM hay khởi động lại máy thì chạy lại lệnh: profile đã đăng nhập chỉ
   được giao lại cho Deti (cổng mới).
