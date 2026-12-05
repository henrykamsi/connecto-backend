// Run from the server folder:   node apply-chat-patch.js
// Safe: makes a backup, makes exactly 2 edits, syntax-checks, auto-restores on any problem.
const fs = require('fs');
const { execSync } = require('child_process');

const FILE = 'server.js';
if (!fs.existsSync(FILE)) { console.error('Run this inside the server folder (server.js not found).'); process.exit(1); }
if (!fs.existsSync('src/routes/chat-live.js') || !fs.existsSync('src/websocket/realtime.js')) {
  console.error('Copy chat-live.js into src/routes/ and realtime.js into src/websocket/ first.'); process.exit(1);
}

const original = fs.readFileSync(FILE, 'utf8');
if (original.includes('/api/v1/chat/live')) { console.log('Already patched. Nothing to do.'); process.exit(0); }

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backup = `server.js.bak.${stamp}.before-chat-live`;
fs.writeFileSync(backup, original);
console.log('Backup saved:', backup);

let s = original;

// EDIT 1: mount the new router right after the JSON body parser
const anchor1 = 'app.use(express.json({ limit: "10mb" }));';
if (s.split(anchor1).length !== 2) { console.error('Anchor 1 not found exactly once. No changes made.'); process.exit(1); }
s = s.replace(anchor1, anchor1 + '\napp.use("/api/v1/chat/live", require("./src/routes/chat-live")); /* [CHAT-LIVE] */');

// EDIT 2: real online/offline in the conversation list
const anchor2 = 'other_presence: "offline"';
if (s.split(anchor2).length !== 2) { console.error('Anchor 2 not found exactly once. No changes made.'); process.exit(1); }
s = s.replace(anchor2, 'other_presence: (require("./src/websocket/realtime").isOnline(row.other_user_id) ? "online" : "offline")');

fs.writeFileSync(FILE, s);
try {
  execSync('node --check server.js', { stdio: 'pipe' });
  execSync('node --check src/routes/chat-live.js', { stdio: 'pipe' });
  execSync('node --check src/websocket/realtime.js', { stdio: 'pipe' });
  console.log('Syntax check passed. Patch applied. Restart the server now.');
} catch (e) {
  fs.writeFileSync(FILE, original);
  console.error('Syntax check FAILED, server.js restored to the original.\n' + (e.stderr || e.message));
  process.exit(1);
}
