require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { query, run } = require('./src/db');

const clean = v => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
const [song, title, artist, cover, owner] = process.argv.slice(2);
if (!song || !title || !artist) { console.log('Usage: node upload-song.js "/path/song.mp3" "Title" "Artist" ["/path/cover.jpg"] ["owner_username"]'); process.exit(1); }
if (!fs.existsSync(song)) { console.log('Song file not found: ' + song); process.exit(1); }

const id = clean(process.env.MUSIC_B2_KEY_ID), key = clean(process.env.MUSIC_B2_APP_KEY);
const ep = clean(process.env.MUSIC_B2_ENDPOINT), bucket = clean(process.env.MUSIC_B2_BUCKET);
if (!id || !key || !ep || !bucket) { console.log('MUSIC_B2_* keys are missing in ~/connecto/.env (run: bash music-setup.sh)'); process.exit(1); }
const endpoint = /^https?:\/\//.test(ep) ? ep : 'https://' + ep;
const host = endpoint.replace(/^https?:\/\//, '');
const s3 = new S3Client({ region: clean(process.env.MUSIC_B2_REGION) || 'us-east-005', endpoint,
  credentials: { accessKeyId: id, secretAccessKey: key }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' });

const TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
                '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

(async () => {
  const soundId = crypto.randomUUID();
  const ext = path.extname(song).toLowerCase();
  if (!TYPES[ext] || !TYPES[ext].startsWith('audio/')) { console.log('Unsupported song type: ' + ext); process.exit(1); }
  const audioKey = `songs/${soundId}${ext}`;
  console.log('Uploading song...');
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: audioKey, Body: fs.readFileSync(song), ContentType: TYPES[ext] }));
  let coverUrl = null;
  if (cover) {
    const cext = path.extname(cover).toLowerCase();
    if (!TYPES[cext] || !TYPES[cext].startsWith('image/')) { console.log('Unsupported cover type: ' + cext); process.exit(1); }
    const coverKey = `covers/${soundId}${cext}`;
    console.log('Uploading cover...');
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: coverKey, Body: fs.readFileSync(cover), ContentType: TYPES[cext] }));
    coverUrl = `https://${bucket}.${host}/${coverKey}`;
  }
  let ownerId = null;
  if (owner) {
    const u = await query('SELECT id FROM users WHERE username=$1 LIMIT 1', [owner]);
    if (!u.rows.length) { console.log('No user with username: ' + owner); process.exit(1); }
    ownerId = u.rows[0].id;
  }
  await run('INSERT INTO sounds (id, user_id, title, artist_name, audio_url, cover_art_url) VALUES ($1,$2,$3,$4,$5,$6)',
    [soundId, ownerId, title, artist, `https://${bucket}.${host}/${audioKey}`, coverUrl]);
  console.log('DONE. "' + title + '" by ' + artist + ' is uploaded and searchable in the app (id ' + soundId + ').');
  process.exit(0);
})().catch(e => { console.log('FAILED: ' + (e.name || 'Error') + ': ' + (e.message || e)); process.exit(1); });
