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

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const isAdmin = id => config.adminTelegramIds.map(String).includes(String(id));
const cleanText = value => String(value || '').trim().slice(0, 1200);

async function saveFile(buffer, filename, contentType, metadata) {
  return new Promise((resolve, reject) => {
    const stream = bucket.openUploadStream(filename, { contentType, metadata });
    stream.on('error', reject);
    stream.on('finish', () => resolve(stream.id));
    const input = new PassThrough();
    input.end(buffer);
    input.pipe(stream);
  });
}

async function saveTelegramFile(fileId, filename, contentType, type, description, user) {
  const link = await bot.getFileLink(fileId);
  const response = await fetch(link);
  if (!response.ok) throw new Error('Telegram file download failed.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > config.maxFileSize) throw new Error('File is larger than the allowed limit.');
  const id = await saveFile(buffer, filename, contentType, { type, description, uploadedBy: String(user.id) });
  await db.collection('gallery').insertOne({
    fileId: id,
    title: type === 'animation' ? path.basename(filename, '.html') : 'A little memory',
    description,
    type,
    contentType,
    filename,
    createdAt: new Date(),
    uploadedBy: String(user.id)
  });
  return id;
}

function startBot() {
  if (!config.telegramBotToken || config.telegramBotToken.startsWith('PASTE_')) return;
  bot = new TelegramBot(config.telegramBotToken, { polling: true });
  bot.onText(/^\/start/, async message => {
    const text = isAdmin(message.from.id)
      ? 'Welcome, admin. Send me an HTML file to add an animation. Send a photo with a caption to add a memory with its description. Use /help for details.'
      : 'This is a private gallery bot.';
    bot.sendMessage(message.chat.id, text);
  });
  bot.onText(/^\/help/, message => {
    if (isAdmin(message.from.id)) bot.sendMessage(message.chat.id, 'Send an .html document to publish an animation. Send a photo with a caption to publish an image and description. Use /list to view entries and /delete ID to remove one.');
  });
  bot.onText(/^\/list/, async message => {
    if (!isAdmin(message.from.id)) return;
    const items = await db.collection('gallery').find({}, { projection: { title: 1, type: 1, description: 1 } }).sort({ createdAt: -1 }).limit(30).toArray();
    bot.sendMessage(message.chat.id, items.length ? items.map(x => `${x._id} | ${x.type} | ${x.title}`).join('\n') : 'The gallery is empty.');
  });
  bot.onText(/^\/delete\s+([a-f\d]{24})$/i, async (message, match) => {
    if (!isAdmin(message.from.id)) return;
    const id = new ObjectId(match[1]);
    const item = await db.collection('gallery').findOne({ _id: id });
    if (!item) return bot.sendMessage(message.chat.id, 'I could not find that item.');
    await db.collection('gallery').deleteOne({ _id: id });
    await bucket.delete(item.fileId).catch(() => {});
    bot.sendMessage(message.chat.id, 'Removed from the gallery.');
  });
  bot.on('document', async message => {
    if (!isAdmin(message.from.id)) return;
    const doc = message.document;
    const filename = doc.file_name || 'animation.html';
    if (!filename.toLowerCase().endsWith('.html')) return bot.sendMessage(message.chat.id, 'Please send an HTML animation file.');
    try {
      const id = await saveTelegramFile(doc.file_id, filename, 'text/html', 'animation', cleanText(message.caption), message.from);
      bot.sendMessage(message.chat.id, `Animation added successfully.\nID: ${id}`);
    } catch (error) {
      bot.sendMessage(message.chat.id, error.message || 'Upload failed.');
    }
  });
  bot.on('photo', async message => {
    if (!isAdmin(message.from.id)) return;
    const photo = message.photo[message.photo.length - 1];
    try {
      const description = cleanText(message.caption) || 'A little moment worth remembering.';
      const id = await saveTelegramFile(photo.file_id, `memory-${Date.now()}.jpg`, 'image/jpeg', 'image', description, message.from);
      bot.sendMessage(message.chat.id, `Photo and description added.\nID: ${id}`);
    } catch (error) {
      bot.sendMessage(message.chat.id, error.message || 'Upload failed.');
    }
  });
  bot.on('polling_error', error => console.error(error.message));
}

app.get('/api/gallery', async (_req, res) => {
  const items = await db.collection('gallery').find({}, { projection: { fileId: 0, uploadedBy: 0 } }).sort({ createdAt: -1 }).toArray();
  res.json(items.map(item => ({ ...item, _id: String(item._id), url: `/media/${item._id}` })));
});

app.get('/media/:id', async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const item = await db.collection('gallery').findOne({ _id: new ObjectId(req.params.id) });
  if (!item) return res.sendStatus(404);
  res.set('Content-Type', item.contentType || 'application/octet-stream');
  res.set('Cache-Control', 'public, max-age=3600');
  bucket.openDownloadStream(item.fileId).on('error', () => res.sendStatus(404)).pipe(res);
});

app.get('/watch/:id', async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const item = await db.collection('gallery').findOne({ _id: new ObjectId(req.params.id), type: 'animation' });
  if (!item) return res.sendStatus(404);
  res.type('html');
  bucket.openDownloadStream(item.fileId).on('error', () => res.sendStatus(404)).pipe(res);
});

async function main() {
  if (!config.mongoUri || config.mongoUri.startsWith('PASTE_')) throw new Error('Add your rotated MongoDB connection string in config.js.');
  await client.connect();
  db = client.db(config.databaseName);
  bucket = new GridFSBucket(db, { bucketName: 'galleryFiles' });
  await db.collection('gallery').createIndex({ createdAt: -1 });
  const existingWisteria = await db.collection('gallery').findOne({ filename: 'wisteria.html' });
  const wisteriaPath = path.join(__dirname, 'public', 'gallery', 'wisteria.html');
  if (!existingWisteria && fs.existsSync(wisteriaPath)) {
    const fileId = await saveFile(fs.readFileSync(wisteriaPath), 'wisteria.html', 'text/html', { type: 'animation', description: 'A little wisteria surprise.' });
    await db.collection('gallery').insertOne({ fileId, title: 'Wisteria', description: 'A little wisteria surprise.', type: 'animation', contentType: 'text/html', filename: 'wisteria.html', createdAt: new Date(), uploadedBy: 'system' });
  }
  startBot();
  app.listen(config.port, '0.0.0.0', () => console.log(`Gallery running on port ${config.port}`));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
