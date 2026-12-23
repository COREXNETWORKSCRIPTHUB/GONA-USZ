const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
const PORT = process.env.PORT || 3000;

const MAX_GB = Number(process.env.MAX_FILE_SIZE_GB || 100);
const MAX_BYTES = MAX_GB * 1024 * 1024 * 1024;

// โหมด 1: Cloudflare R2 / S3-compatible (ถาวรแม้ใช้ Render Free และไม่กินดิสก์/แบนด์วิดท์ของ Render)
const S3_ENDPOINT = (process.env.S3_ENDPOINT || '').trim();
const S3_BUCKET = (process.env.S3_BUCKET || '').trim();
const S3_ACCESS_KEY_ID = (process.env.S3_ACCESS_KEY_ID || '').trim();
const S3_SECRET_ACCESS_KEY = (process.env.S3_SECRET_ACCESS_KEY || '').trim();
const S3_REGION = (process.env.S3_REGION || 'auto').trim();
const S3_META_KEY = '_gkov_ua_meta/files.json';

const USE_S3 = Boolean(S3_ENDPOINT && S3_BUCKET && S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY);

let s3 = null;
if (USE_S3) {
  s3 = new S3Client({
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    credentials: {
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY
    }
  });
}

// โหมด 2: Render Persistent Disk (ตั้ง UPLOAD_DIR=/var/data ให้ตรงกับ Mount Path)
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
const META_FILE = path.join(UPLOAD_DIR, 'files.json');

if (!USE_S3) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

function safeId() {
  return crypto.randomBytes(6).toString('hex');
}

function fixOriginalName(name) {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function nowThai() {
  return new Date().toLocaleString('th-TH', {
    timeZone: 'Asia/Bangkok',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function buildContentDisposition(fileName) {
  const safeAscii = (fileName || 'file').replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(fileName || 'file')}`;
}

async function streamToString(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readMeta() {
  if (USE_S3) {
    try {
      const resp = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: S3_META_KEY }));
      const text = await streamToString(resp.Body);
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err && (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404)) {
        return [];
      }
      console.error('Failed to read S3 metadata:', err);
      return [];
    }
  }
  try {
    if (!fs.existsSync(META_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('Failed to read local metadata:', err);
    return [];
  }
}

async function writeMeta(items) {
  const payload = JSON.stringify(items, null, 2);
  if (USE_S3) {
    await s3.send(new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: S3_META_KEY,
      Body: payload,
      ContentType: 'application/json; charset=utf-8'
    }));
    return;
  }
  fs.writeFileSync(META_FILE, payload, 'utf8');
}

// สำหรับโหมด Persistent Disk
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(fixOriginalName(file.originalname || '')).replace(/[^a-zA-Z0-9.]/g, '');
    cb(null, `${Date.now()}-${safeId()}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: MAX_BYTES } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// บอกหน้าเว็บว่าระบบกำลังใช้โหมดเก็บไฟล์ถาวรแบบไหน
app.get('/api/config', (_req, res) => {
  res.json({
    storageMode: USE_S3 ? 's3' : 'disk',
    maxGb: MAX_GB,
    persistentLabel: USE_S3 ? 'Cloud Storage (R2/S3 ถาวร)' : 'Persistent Disk'
  });
});

// ดึงรายการไฟล์
app.get('/api/files', async (_req, res) => {
  try {
    let items = await readMeta();
    if (!USE_S3) {
      items = items.filter((item) => fs.existsSync(path.join(UPLOAD_DIR, item.storedName)));
    }
    res.json({ maxGb: MAX_GB, storageMode: USE_S3 ? 's3' : 'disk', files: items });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ไม่สามารถโหลดรายการไฟล์ได้' });
  }
});

// ดึงข้อมูลไฟล์เดียว
app.get('/api/files/:id', async (req, res) => {
  try {
    const items = await readMeta();
    const found = items.find((f) => f.id === req.params.id);
    if (!found) return res.status(404).json({ error: 'ไม่พบไฟล์นี้' });
    if (!USE_S3 && !fs.existsSync(path.join(UPLOAD_DIR, found.storedName))) {
      return res.status(404).json({ error: 'ไฟล์ไม่มีอยู่บนเซิร์ฟเวอร์แล้ว' });
    }
    res.json({ file: found, maxGb: MAX_GB });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'เกิดข้อผิดพลาดในการดึงข้อมูลไฟล์' });
  }
});

// โหมด R2/S3: ขอลิงก์อัปโหลดตรง (Presigned PUT URL)
app.post('/api/upload/init', async (req, res) => {
  if (!USE_S3) {
    return res.status(400).json({ error: 'เซิร์ฟเวอร์ไม่ได้เปิดโหมด R2/S3' });
  }
  const { name, size, mimeType } = req.body || {};
  if (!name || typeof size !== 'number' || size < 0) {
    return res.status(400).json({ error: 'ข้อมูลไฟล์ไม่ครบถ้วน' });
  }
  if (size > MAX_BYTES) {
    return res.status(413).json({ error: `ไฟล์มีขนาดเกิน ${MAX_GB} GB` });
  }
  try {
    const id = safeId();
    const ext = path.extname(name).replace(/[^a-zA-Z0-9.]/g, '');
    const key = `files/${Date.now()}-${id}${ext}`;
    const command = new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      ContentType: mimeType || 'application/octet-stream'
    });
    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 3600 });
    res.json({ id, key, uploadUrl });
  } catch (err) {
    console.error('Presign init error:', err);
    res.status(500).json({ error: 'ไม่สามารถสร้างลิงก์อับโหลดได้' });
  }
});

// โหมด R2/S3: บันทึกข้อมูลไฟล์หลังอัปโหลดเสร็จ
app.post('/api/upload/complete', async (req, res) => {
  if (!USE_S3) {
    return res.status(400).json({ error: 'เซิร์ฟเวอร์ไม่ได้เปิดโหมด R2/S3' });
  }
  const { id, key, name, size, mimeType } = req.body || {};
  if (!id || !key || !name || typeof size !== 'number') {
    return res.status(400).json({ error: 'ข้อมูลไฟล์ไม่ครบถ้วน' });
  }
  try {
    const items = await readMeta();
    const entry = {
      id,
      name,
      storedName: key,
      size,
      mimeType: mimeType || 'application/octet-stream',
      uploadedAt: nowThai()
    };
    items.unshift(entry);
    await writeMeta(items);
    res.status(201).json({ file: entry });
  } catch (err) {
    console.error('Complete error:', err);
    res.status(500).json({ error: 'บันทึกข้อมูลไฟล์ไม่สำเร็จ' });
  }
});

// โหมด Persistent Disk: อับโหลดไฟล์ผ่านเซิร์ฟเวอร์ตรง
app.post('/api/upload', (req, res) => {
  if (USE_S3) {
    return res.status(400).json({ error: 'โหมด R2/S3 กรุณาอัปโหลดผ่าน /api/upload/init' });
  }
  upload.array('files')(req, res, async (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `ไฟล์มีขนาดเกิน ${MAX_GB} GB` });
      }
      return res.status(400).json({ error: 'ไม่สามารถอับโหลดไฟล์ได้: ' + err.message });
    }
    const uploaded = req.files || [];
    if (uploaded.length === 0) {
      return res.status(400).json({ error: 'กรุณาเลือกไฟล์ก่อนอับโหลด' });
    }
    try {
      const items = await readMeta();
      const timestamp = nowThai();
      const added = uploaded.map((file) => {
        const entry = {
          id: safeId(),
          name: fixOriginalName(file.originalname || 'file'),
          storedName: file.filename,
          size: file.size,
          mimeType: file.mimetype || 'application/octet-stream',
          uploadedAt: timestamp
        };
        items.unshift(entry);
        return entry;
      });
      await writeMeta(items);
      res.status(201).json({ uploaded: added });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'บันทึกข้อมูลไฟล์ไม่สำเร็จ' });
    }
  });
});

// ดาวน์โหลดไฟล์จริง (รองรับทั้ง R2/S3 และ Persistent Disk)
app.get('/api/download/:id', async (req, res) => {
  try {
    const items = await readMeta();
    const found = items.find((f) => f.id === req.params.id);
    if (!found) return res.status(404).send('ไม่พบไฟล์ที่ต้องการดาวน์โหลด');

    if (USE_S3) {
      const command = new GetObjectCommand({
        Bucket: S3_BUCKET,
        Key: found.storedName,
        ResponseContentDisposition: buildContentDisposition(found.name)
      });
      const signedUrl = await getSignedUrl(s3, command, { expiresIn: 3600 });
      return res.redirect(302, signedUrl);
    }

    const fullPath = path.join(UPLOAD_DIR, found.storedName);
    if (!fs.existsSync(fullPath)) return res.status(404).send('ไม่พบไฟล์บนเซิร์ฟเวอร์');
    res.download(fullPath, found.name);
  } catch (err) {
    console.error('Download error:', err);
    res.status(500).send('เกิดข้อผิดพลาดในการดาวน์โหลดไฟล์');
  }
});

// ลบไฟล์
app.delete('/api/files/:id', async (req, res) => {
  try {
    const items = await readMeta();
    const idx = items.findIndex((f) => f.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'ไม่พบไฟล์นี้' });
    const [removed] = items.splice(idx, 1);
    await writeMeta(items);

    if (USE_S3) {
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: removed.storedName }));
      } catch (err) {
        console.error('S3 delete error:', err);
      }
    } else {
      const fullPath = path.join(UPLOAD_DIR, removed.storedName);
      if (fs.existsSync(fullPath)) {
        try { fs.unlinkSync(fullPath); } catch (err) { console.error(err); }
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ไม่สามารถลบไฟล์ได้' });
  }
});

app.get('/download/:id', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`GKOV UA server listening on port ${PORT}`);
  console.log(`Storage mode: ${USE_S3 ? 'Cloudflare R2 / S3 (' + S3_BUCKET + ')' : 'Persistent Disk (' + UPLOAD_DIR + ')'}`);
});
