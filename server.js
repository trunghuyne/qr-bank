const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();
const PORT = 80;
const HISTORY_FILE = path.join(__dirname, 'history.json');
const TRANSACTIONS_FILE = path.join(__dirname, 'transactions.json');
const TEMPLATES_FILE = path.join(__dirname, 'templates.json');
const PREFIXES_FILE = path.join(__dirname, 'prefixes.json');
// Bao mat: khong co gia tri mac dinh cho token/PIN trong code.
// Dat WEBHOOK_TOKEN va ADMIN_PIN trong bien moi truong / file .env (xem .env.example).
// Neu thieu, server dung khoi dong de khong chay voi khoa mac dinh da tung bi commit len repo public.
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN;
const BANK_ACC = process.env.BANK_ACC || '98786879';
const BANK_CODE = process.env.BANK_CODE || 'MBBank';
const BANK_HOLDER = process.env.BANK_HOLDER || 'CONG TY TNHH TM VA DV THANH PHAT TECH';
if (!WEBHOOK_TOKEN || !ADMIN_PIN) {
    console.error('Thieu WEBHOOK_TOKEN hoac ADMIN_PIN trong bien moi truong. Tao file .env theo .env.example roi khoi dong lai.');
    process.exit(1);
}

function verifyAdminPin(req, res) {
    const pin = String(req.headers['x-admin-pin'] || req.query.pin || req.body?.pin || '').trim();
    if (pin !== ADMIN_PIN) {
        res.status(403).json({ success: false, error: 'Mã PIN không đúng' });
        return false;
    }
    return true;
}

const sseClients = new Set();
let currentQrState = { amount: 0, des: '', updatedAt: Date.now() };

app.use(express.json());
app.use(express.text({ type: 'text/*' }));

// Chi phuc vu cac file giao dien cong khai. Chan truy cap truc tiep toi
// file du lieu (*.json), code server (*.js), Dockerfile, .env...
// Truoc day express.static(__dirname) cho phep tai /transactions.json,
// /history.json va /server.js tu web.
const PUBLIC_FILES = new Set(['index.html', 'display.html', 'logo.png']);
app.use((req, res, next) => {
    const reqPath = decodeURIComponent(req.path || '');
    if (reqPath.startsWith('/api/')) return next();
    // /display la route rieng cua server (app.get('/display') o duoi), phai cho qua
    // middleware nay thi moi toi duoc route do. Truoc day thieu no nen /display tra 404.
    if (reqPath === '/' || reqPath === '/display' || PUBLIC_FILES.has(reqPath.slice(1))) return next();
    return res.status(404).send('Khong tim thay');
});
app.use(express.static(__dirname, { index: 'index.html' }));

app.get('/api/health', (req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
});

// Cau hinh ngan hang (khong chua secret) de giao dien lay tu server thay vi hardcode o 3 noi.
app.get('/api/config', (req, res) => {
    res.json({ bank: { acc: BANK_ACC, bank: BANK_CODE, holder: BANK_HOLDER } });
});

function readJsonArray(filePath) {
    if (!fs.existsSync(filePath)) {
        return [];
    }
    try {
        const data = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(data || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
        return [];
    }
}

function writeJsonArray(filePath, data) {
    // Ghi atomically: ghi file tam roi doi ten, tranh file JSON bi hong khi crash giua luc ghi.
    const tmpPath = filePath + '.tmp-' + process.pid;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
}

function readHistory() {
    return readJsonArray(HISTORY_FILE);
}

function writeHistory(history) {
    writeJsonArray(HISTORY_FILE, history);
}

function formatNow() {
    const now = new Date();
    return `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')} ${now.getDate()}/${now.getMonth() + 1}/${now.getFullYear()}`;
}

// Đọc lịch sử từ file history.json
app.get('/api/history', (req, res) => {
    res.json(readHistory());
});

// Lưu lịch sử mới vào file history.json
app.post('/api/history', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    const rawAmount = req.body?.amount;
    const numericAmount = Number(rawAmount);
    const cleanAmount = Number.isFinite(numericAmount) && numericAmount >= 0 ? String(Math.floor(numericAmount)) : '0';
    const cleanDes = typeof req.body?.des === 'string' && req.body.des.trim() ? req.body.des.trim() : 'Không có nội dung';

    let history = readHistory();
    const timeStr = formatNow();

    // Tránh lưu trùng liên tiếp khi nhân viên bấm cập nhật nhiều lần
    if (history.length > 0 && String(history[0].amount) === cleanAmount && history[0].des === cleanDes) {
        history[0].id = Date.now();
        history[0].time = timeStr;
    } else {
        history.unshift({
            id: Date.now(),
            amount: cleanAmount,
            des: cleanDes,
            time: timeStr
        });
    }

    // Giữ tối đa 50 mục lịch sử gần nhất
    if (history.length > 50) history = history.slice(0, 50);

    writeHistory(history);
    res.json({ success: true, history });
});

// Xóa một mục lịch sử theo id
app.delete('/api/history/:id', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    const targetId = Number(req.params.id);
    const history = readHistory().filter(item => Number(item.id) !== targetId);
    writeHistory(history);
    res.json({ success: true, history });
});

// Xóa toàn bộ lịch sử
app.delete('/api/history', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    writeHistory([]);
    res.json({ success: true });
});

function broadcastTransaction(tx) {
    const payload = `data: ${JSON.stringify(tx)}\n\n`;
    for (const client of sseClients) {
        client.write(payload);
    }
}

function sanitizeRawText(text) {
    return String(text || '')
        .replace(/(\|\s*SD\s*:\s*)[^|\n]+/gi, '$1[Đã ẩn]')
        .replace(/(So du\s*:\s*|Số dư\s*:\s*)[^|\n.;]+/gi, '$1[Đã ẩn]')
        .trim();
}

function parseMBBankNotification(rawInput, body = {}) {
    const originalText = String(
        rawInput ||
        body.rawText ||
        body.text ||
        body.message ||
        body.content ||
        body.notification ||
        ''
    ).trim();

    let amount = Number(body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
        const creditMatch = originalText.match(/\+\s*([\d.,]+)\s*(?:VND|VNĐ|đ|d)?/i);
        if (!creditMatch) {
            return { ignored: true, reason: 'Không phải giao dịch cộng tiền (+)' };
        }
        amount = Number(creditMatch[1].replace(/[.,\s]/g, ''));
    }

    if (!Number.isFinite(amount) || amount <= 0) {
        return { ignored: true, reason: 'Số tiền không hợp lệ' };
    }

    let des = typeof body.des === 'string' && body.des.trim() ? body.des.trim() : '';
    if (!des && originalText) {
        const desMatch = originalText.match(/(?:ND|Nội dung|Noi dung|CONTENT|DESC)\s*[:\-]\s*([\s\S]+)/i);
        if (desMatch && desMatch[1]) {
            des = desMatch[1]
                .split(/\|\s*(?:SD|So du|Số dư|Ref)\b/i)[0]
                .replace(/\s*(?:So du|Số dư)\s*[:\-].*$/is, '')
                .replace(/\s+/g, ' ')
                .trim();
        } else {
            des = originalText;
        }
    }

    let sender = typeof body.sender === 'string' && body.sender.trim() ? body.sender.trim() : '';
    if (!sender && originalText) {
        const senderMatch =
            originalText.match(/(?:TU|Từ|Tu|NGUOI GUI|Người gửi|NGUOI CHUYEN|Người chuyển|FROM)\s*[:\-]\s*([^|.;]+)/i) ||
            originalText.match(/MBVCB\.\d+\.\d+\.([A-ZÀ-Ỹ\s]{3,}?)\.(?:chuyen|CT|TT)/i) ||
            originalText.match(/IBFT\s+([A-ZÀ-Ỹ\s]{3,}?)\s+(?:chuyen|CT|TT)/i) ||
            (des || originalText).match(/([A-ZÀ-Ỹ][A-ZÀ-Ỹ\s]{3,}?)\s+(?:chuyen tien|chuyen khoan|CK)\b/i);
        if (senderMatch && senderMatch[1]) {
            sender = senderMatch[1]
                .replace(/\s+/g, ' ')
                .replace(/^VND-TGTT-/i, '')
                .replace(/\s*-\s*\d+\s*$/, '')
                .trim();
        }
    }
    if (!sender) {
        sender = 'Không rõ';
    }

    const timeMatch = originalText.match(/(\d{1,2}:\d{2}(?::\d{2})?\s+\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}\/\d{1,2}\/\d{2,4}\s+\d{1,2}:\d{2})/);
    const time = typeof body.time === 'string' && body.time.trim()
        ? body.time.trim()
        : (timeMatch ? timeMatch[1] : formatNow());

    return {
        ignored: false,
        tx: {
            id: Date.now(),
            sender,
            amount: Math.floor(amount),
            des: des || '(Không có nội dung)',
            time,
            rawText: sanitizeRawText(originalText),
            createdAt: Date.now()
        }
    };
}

// Danh sách lịch sử nhận tiền
app.get('/api/transactions', (req, res) => {
    res.json(readJsonArray(TRANSACTIONS_FILE));
});

// Stream realtime qua SSE để web tự cập nhật khi có tiền về
app.get('/api/transactions/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write('retry: 3000\n\n');

    sseClients.add(res);
    req.on('close', () => {
        sseClients.delete(res);
    });
});

// Webhook nhận thông báo MB Bank từ iPhone Shortcuts / Android Automation
app.post('/api/bank-webhook', (req, res) => {
    const body = typeof req.body === 'string' ? { rawText: req.body } : (req.body || {});
    const token = req.headers['x-webhook-token'] || req.query.token || body.token || '';

    if (WEBHOOK_TOKEN && token !== WEBHOOK_TOKEN) {
        return res.status(401).json({ success: false, error: 'Sai webhook token' });
    }

    const parsed = parseMBBankNotification(typeof req.body === 'string' ? req.body : '', body);
    if (parsed.ignored) {
        return res.json({ success: true, ignored: true, reason: parsed.reason });
    }

    let transactions = readJsonArray(TRANSACTIONS_FILE);
    const newTx = parsed.tx;

    // Chống trùng lặp nếu điện thoại gửi lại cùng 1 thông báo trong 2 phút
    const isDuplicate = transactions.slice(0, 10).some(item =>
        Number(item.amount) === newTx.amount &&
        item.rawText &&
        newTx.rawText &&
        item.rawText === newTx.rawText &&
        Math.abs((newTx.createdAt || 0) - (item.createdAt || 0)) < 120000
    );

    if (isDuplicate) {
        return res.json({ success: true, duplicate: true });
    }

    transactions.unshift(newTx);
    if (transactions.length > 200) {
        transactions = transactions.slice(0, 200);
    }

    writeJsonArray(TRANSACTIONS_FILE, transactions);
    broadcastTransaction(newTx);
    res.json({ success: true, transaction: newTx });
});

// Xóa một giao dịch nhận tiền
app.delete('/api/transactions/:id', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    const targetId = Number(req.params.id);
    const transactions = readJsonArray(TRANSACTIONS_FILE).filter(item => Number(item.id) !== targetId);
    writeJsonArray(TRANSACTIONS_FILE, transactions);
    res.json({ success: true, transactions });
});

// Xóa toàn bộ lịch sử nhận tiền
app.delete('/api/transactions', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    writeJsonArray(TRANSACTIONS_FILE, []);
    res.json({ success: true });
});

// Đồng bộ QR hiện tại sang Màn hình phụ cho khách quét (/display)
app.get('/display', (req, res) => {
    res.sendFile(path.join(__dirname, 'display.html'));
});

app.get('/api/current-qr', (req, res) => {
    res.json(currentQrState);
});

app.post('/api/current-qr', (req, res) => {
    const rawAmount = Number(req.body?.amount);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.floor(rawAmount) : 0;
    const des = typeof req.body?.des === 'string' ? req.body.des.trim() : '';
    currentQrState = { amount, des, updatedAt: Date.now() };

    const payload = `event: qr_update\ndata: ${JSON.stringify(currentQrState)}\n\n`;
    for (const client of sseClients) {
        client.write(payload);
    }
    res.json({ success: true, currentQr: currentQrState });
});

function normalizeChipItems(rawList, forceTrailingSpace = false) {
    return (Array.isArray(rawList) ? rawList : [])
        .map((item, idx) => {
            const rawValue = typeof item?.value === 'string' ? item.value : '';
            if (!rawValue.trim()) return null;
            const trailingSpace = forceTrailingSpace || rawValue.endsWith(' ');
            const value = rawValue.trim().replace(/\s+/g, ' ').toUpperCase() + (trailingSpace ? ' ' : '');
            const label = typeof item?.label === 'string' && item.label.trim()
                ? item.label.trim()
                : (forceTrailingSpace ? value.trim() : (trailingSpace ? value.trim() + ' ...' : value.trim()));
            return {
                id: Number(item?.id) || (Date.now() + idx),
                label,
                value,
                accent: Boolean(item?.accent)
            };
        })
        .filter(Boolean);
}

// Đọc & lưu danh sách mẫu nội dung hay dùng
app.get('/api/templates', (req, res) => {
    res.json(readJsonArray(TEMPLATES_FILE));
});

app.put('/api/templates', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    const cleaned = normalizeChipItems(req.body?.templates, false);
    writeJsonArray(TEMPLATES_FILE, cleaned);
    res.json({ success: true, templates: cleaned });
});

// Đọc & lưu danh sách tiền tố nhanh
app.get('/api/prefixes', (req, res) => {
    res.json(readJsonArray(PREFIXES_FILE));
});

app.put('/api/prefixes', (req, res) => {
    if (!verifyAdminPin(req, res)) return;
    const cleaned = normalizeChipItems(req.body?.prefixes, true);
    writeJsonArray(PREFIXES_FILE, cleaned);
    res.json({ success: true, prefixes: cleaned });
});

// Proxy ảnh QR để nút Copy Ảnh / Tải Ảnh không bị lỗi CORS
app.get('/api/qr', (req, res) => {
    const amount = Number(req.query.amount) || 0;
    const des = encodeURIComponent(String(req.query.des || ''));
    const holder = encodeURIComponent(BANK_HOLDER);
    const url = `https://vietqr.app/img?acc=${BANK_ACC}&bank=${BANK_CODE}&amount=${amount}&des=${des}&fullacc=true&holder=${holder}&template=compact&showinfo=true`;

    https.get(url, (qrRes) => {
        if (qrRes.statusCode !== 200) {
            return res.status(qrRes.statusCode || 502).send('Không tải được ảnh QR');
        }
        res.setHeader('Content-Type', qrRes.headers['content-type'] || 'image/png');
        qrRes.pipe(res);
    }).on('error', () => {
        res.status(502).send('Lỗi kết nối tới vietqr.app');
    });
});

app.listen(PORT, () => {
    console.log(`Server đang chạy tại port ${PORT}`);
});