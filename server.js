const express = require('express');
const { MongoClient, GridFSBucket, ObjectId } = require('mongodb');
const TelegramBot = require('node-telegram-bot-api');
const config = require('./config');
const path = require('path');
const fs = require('fs');
const { PassThrough } = require('stream');

const app = express();
const client = new MongoClient(config.mongoUri);
let db;
let bucket;
let bot;
const pending = new Map();

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const isAdmin = id => (config.adminTelegramIds || []).map(String).includes(String(id));
const cleanText = (value, max = 180) => String(value || '').trim().slice(0, max);
const parseCaption = (caption, fallback) => {
  const lines = String(caption || '').split('\n');
  const first = lines.shift() || '';
  const parts = first.split('|');
  const title = cleanText(parts.shift(), 90) || fallback;
  const description = cleanText([parts.join('|'), ...lines].join('\n'), 1200);
  return { title, description };
};

async function saveBuffer(buffer, filename, contentType, metadata) {
  return new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, { contentType, metadata });
    stream.on('error', reject);
    stream.on('finish', () => resolve(stream.id));
    const input = new PassThrough();
    input.end(buffer);
    input.pipe(stream);
  });
}

async function addEntry(buffer, filename, contentType, type, title, description, userId) {
  if (buffer.length > config.maxFileSize) throw new Error(`File exceeds the ${Math.round(config.maxFileSize / 1024 / 1024)} MB limit.`);
  const fileId = await saveBuffer(buffer, filename, contentType, { type, title, description, uploadedBy: String(userId) });
  const result = await db.collection('gallery').insertOne({ fileId, title, description, type, contentType, filename, createdAt: new Date(), uploadedBy: String(userId) });
  return String(result.insertedId);
}

async function downloadTelegramFile(fileId) {
  const url = await bot.getFileLink(fileId);
  const response = await fetch(url);
  if (!response.ok) throw new Error('Telegram could not provide that file. Try sending it again.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > config.maxFileSize) throw new Error(`That file is too large. Maximum size is ${Math.round(config.maxFileSize / 1024 / 1024)} MB.`);
  return buffer;
}

function startBot() {
  if (!config.telegramBotToken || config.telegramBotToken.startsWith('PASTE_')) return;
  bot = new TelegramBot(config.telegramBotToken, { polling: true });
  const send = (chatId, message, options = {}) => bot.sendMessage(chatId, message, { ...options, disable_web_page_preview: true });
  const adminOnly = message => {
    if (isAdmin(message.from.id)) return true;
    send(message.chat.id, 'Sorry, this bot is private. Only the gallery admin can use these commands.');
    return false;
  };

  bot.onText(/^\/start(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    send(message.chat.id, 'Welcome to your gallery studio ♡\n\nUse /help to see the simple upload commands.');
  });

  bot.onText(/^\/help(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    send(message.chat.id, '♡ GALLERY STUDIO COMMANDS\n\n/newphoto — start a photo upload\n/newanimation — start an HTML animation upload\n/list — show saved items and their IDs\n/delete ID — delete an item\n/cancel — cancel the current upload\n\nYou can also send a photo directly with a caption, or send an .html document with a caption.\n\nCaption format:\nTitle | Description\n\nExample:\nOur Christmas memory | A little moment I want you to remember.');
  });

  bot.onText(/^\/newphoto(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'image');
    send(message.chat.id, 'PHOTO UPLOAD ♡\n\nNow send me the photo. Add a caption like this:\nTitle | Description\n\nExample:\nA sunny afternoon | One of my favorite little moments.\n\nSend /cancel if you change your mind.');
  });

  bot.onText(/^\/newanimation(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'animation');
    send(message.chat.id, 'ANIMATION UPLOAD ✧\n\nNow send your .html file as a document. Add a caption like this:\nTitle | Description\n\nExample:\nA little rose garden | A tiny surprise made just for you.\n\nSend /cancel to stop.');
  });

  bot.onText(/^\/cancel(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.delete(String(message.from.id));
    send(message.chat.id, 'Upload cancelled. Nothing was added.');
  });

  bot.onText(/^\/list(?:@\w+)?$/, async message => {
    if (!adminOnly(message)) return;
    try {
      const items = await db.collection('gallery').find({}, { projection: { title: 1, type: 1, description: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(40).toArray();
      if (!items.length) return send(message.chat.id, 'Your gallery is still waiting for its first memory. ♡');
      const lines = items.map((item, index) => `${index + 1}. ${item.type === 'image' ? '📷 Photo' : '✨ Animation'}\n${item.title}\nID: ${item._id}`);
      for (let i = 0; i < lines.length; i += 8) send(message.chat.id, lines.slice(i, i + 8).join('\n\n'));
    } catch {
      send(message.chat.id, 'I could not load the gallery list. Please try again.');
    }
  });

  bot.onText(/^\/delete(?:@\w+)?\s+([a-f\d]{24})$/i, async (message, match) => {
    if (!adminOnly(message)) return;
    try {
      const item = await db.collection('gallery').findOne({ _id: new ObjectId(match[1]) });
      if (!item) return send(message.chat.id, 'I could not find that item. Check the ID with /list.');
      await db.collection('gallery').deleteOne({ _id: item._id });
      await bucket.delete(item.fileId).catch(() => {});
      send(message.chat.id, `Removed “${item.title}” from the gallery.`);
    } catch {
      send(message.chat.id, 'Delete failed. Check the ID and try again.');
    }
  });

  bot.on('photo', async message => {
    if (!isAdmin(message.from.id)) return;
    const mode = pending.get(String(message.from.id));
    if (mode && mode !== 'image') return send(message.chat.id, 'You started an animation upload. Please send an .html document or use /cancel.');
    try {
      const photo = message.photo[message.photo.length - 1];
      const buffer = await downloadTelegramFile(photo.file_id);
      const details = parseCaption(message.caption, 'A little memory');
      const id = await addEntry(buffer, `photo-${Date.now()}.jpg`, 'image/jpeg', 'image', details.title, details.description, message.from.id);
      pending.delete(String(message.from.id));
      send(message.chat.id, `PHOTO SAVED ♡\n\n${details.title}\n${details.description || 'No description added.'}\n\nGallery ID: ${id}\nYour photo is now in the photo gallery.`);
    } catch (error) {
      send(message.chat.id, error.message || 'Photo upload failed. Please try again.');
    }
  });

  bot.on('document', async message => {
    if (!isAdmin(message.from.id)) return;
    const doc = message.document;
    const filename = cleanText(doc.file_name || 'surprise.html', 120);
    if (!filename.toLowerCase().endsWith('.html') && doc.mime_type !== 'text/html') return send(message.chat.id, 'That file is not HTML. Send an .html animation document.');
    const mode = pending.get(String(message.from.id));
    if (mode && mode !== 'animation') return send(message.chat.id, 'You started a photo upload. Send a photo or use /cancel.');
    try {
      const buffer = await downloadTelegramFile(doc.file_id);
      const details = parseCaption(message.caption, path.basename(filename, path.extname(filename)));
      const id = await addEntry(buffer, filename, 'text/html', 'animation', details.title, details.description, message.from.id);
      pending.delete(String(message.from.id));
      send(message.chat.id, `ANIMATION SAVED ✧\n\n${details.title}\n${details.description || 'No description added.'}\n\nGallery ID: ${id}\nYour HTML is now in the separate animation gallery.`);
    } catch (error) {
      send(message.chat.id, error.message || 'Animation upload failed. Please try again.');
    }
  });

  bot.on('polling_error', error => console.error('Telegram polling:', error.message));
}

app.get('/api/gallery', async (req, res) => {
  try {
    const filter = ['image', 'animation'].includes(req.query.type) ? { type: req.query.type } : {};
    const items = await db.collection('gallery').find(filter, { projection: { fileId: 0, uploadedBy: 0 } }).sort({ createdAt: -1 }).toArray();
    res.json(items.map(item => ({ ...item, _id: String(item._id), url: item.type === 'animation' ? `/watch/${item._id}` : `/media/${item._id}` })));
  } catch {
    res.status(500).json({ error: 'Could not load gallery.' });
  }
});

app.get('/media/:id', async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const item = await db.collection('gallery').findOne({ _id: new ObjectId(req.params.id), type: 'image' });
  if (!item) return res.sendStatus(404);
  res.set('Content-Type', item.contentType || 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=86400');
  bucket.openDownloadStream(item.fileId).on('error', () => { if (!res.headersSent) res.sendStatus(404); }).pipe(res);
});

app.get('/watch/:id', async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const item = await db.collection('gallery').findOne({ _id: new ObjectId(req.params.id), type: 'animation' });
  if (!item) return res.sendStatus(404);
  res.type('html');
  res.set('X-Content-Type-Options', 'nosniff');
  bucket.openDownloadStream(item.fileId).on('error', () => { if (!res.headersSent) res.sendStatus(404); }).pipe(res);
});

async function main() {
  if (!config.mongoUri || config.mongoUri.startsWith('PASTE_')) throw new Error('Add your new MongoDB connection string in config.js.');
  await client.connect();
  db = client.db(config.databaseName);
  bucket = new GridFSBucket(db, { bucketName: 'galleryFiles' });
  await db.collection('gallery').createIndex({ createdAt: -1 });
  const oldWisteria = await db.collection('gallery').findOne({ filename: 'wisteria.html' });
  const wisteriaPath = path.join(__dirname, 'public', 'gallery', 'wisteria.html');
  if (!oldWisteria && fs.existsSync(wisteriaPath)) {
    const fileId = await saveBuffer(fs.readFileSync(wisteriaPath), 'wisteria.html', 'text/html', { type: 'animation', title: 'Wisteria', description: 'A little wisteria surprise.' });
    await db.collection('gallery').insertOne({ fileId, title: 'Wisteria', description: 'A little wisteria surprise.', type: 'animation', contentType: 'text/html', filename: 'wisteria.html', createdAt: new Date(), uploadedBy: 'system' });
  }
  startBot();
  app.listen(config.port, '0.0.0.0', () => console.log(`For You, With Love is running on port ${config.port}`));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
