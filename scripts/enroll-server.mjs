import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 4322);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
};

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Niet gevonden');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  // 1. Enrollment UI
  if (pathname === '/' || pathname === '/enroll-faces.html') {
    return sendFile(res, path.join(ROOT_DIR, 'scripts', 'enroll-faces.html'));
  }

  // 2. Lokale @vladmandic/face-api ESM bundle uit node_modules
  if (pathname === '/vendor/face-api.esm.js') {
    return sendFile(
      res,
      path.join(ROOT_DIR, 'node_modules', '@vladmandic', 'face-api', 'dist', 'face-api.esm.js')
    );
  }
  if (pathname === '/vendor/face-api.esm.js.map') {
    return sendFile(
      res,
      path.join(ROOT_DIR, 'node_modules', '@vladmandic', 'face-api', 'dist', 'face-api.esm.js.map')
    );
  }

  // 3. Self-hosted GGZ modelgewichten uit public/models/ggz/
  if (pathname.startsWith('/models/ggz/')) {
    const fileName = path.basename(pathname);
    const modelPath = path.join(ROOT_DIR, 'public', 'models', 'ggz', fileName);
    return sendFile(res, modelPath);
  }

  // 4. Optioneel direct wegschrijven naar src/lib/thomas/faceProfiles.ts (alleen lokaal!)
  if (req.method === 'POST' && pathname === '/api/write-profiles') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 512_000) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed.tsCode !== 'string' || !parsed.tsCode.includes('THOMAS_DESCRIPTORS')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Ongeldige TypeScript payload.' }));
          return;
        }
        const targetFile = path.join(ROOT_DIR, 'src', 'lib', 'thomas', 'faceProfiles.ts');
        fs.writeFileSync(targetFile, parsed.tsCode, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: 'src/lib/thomas/faceProfiles.ts' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Route niet gevonden');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('==============================================================');
  console.log(' MijnGGZ Lokale Face-Enrollment Tool gestart!');
  console.log(` Open in je browser: http://localhost:${PORT}`);
  console.log(' (Deze tool draait uitsluitend lokaal en wordt NIET gedeployed)');
  console.log(' Druk op Ctrl+C om de server te stoppen.');
  console.log('==============================================================');
  console.log('');
});
