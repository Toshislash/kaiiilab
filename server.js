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
const liveClients = new Set();
let changeStream;
const pending = new Map();
const letterDrafts = new Map();
const photoAlbums = new Map();

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: 0, etag: true }));

function publishUpdate(payload = { changed: true }) {
  const packet = `data: ${JSON.stringify(payload)}\n\n`;
  for (const response of liveClients) {
    try { response.write(packet); } catch { liveClients.delete(response); }
  }
}

app.get('/api/events', (req, res) => {
  res.status(200);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ connected: true })}\n\n`);
  liveClients.add(res);
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 20000);
  req.on('close', () => { clearInterval(heartbeat); liveClients.delete(res); });
});

app.get('/api/health', (req, res) => res.json({ ok: Boolean(db && bucket), database: Boolean(db), storage: Boolean(bucket) }));

const isAdmin = id => (config.adminTelegramIds || []).map(String).includes(String(id));
const asObjectId = value => value instanceof ObjectId ? value : ObjectId.isValid(value) ? new ObjectId(value) : null;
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
  publishUpdate({ collection: 'gallery', action: 'insert' });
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
    send(message.chat.id, `♡ GALLERY STUDIO COMMANDS

/newphoto — upload one photo
/newphotos — upload a photo album with one shared title and description
/newanimation — upload an HTML animation
/list — browse gallery items and tap Delete
/newletter — write a letter
/saveletter — publish your letter
/letters — browse letters and tap Delete
/cancel — cancel the current upload

To delete, just open /list or /letters and tap the Delete button. The bot will ask you to confirm before removing anything.

You can also send a photo directly with a caption, or an .html document with a caption.

Caption format:
Title | Description

Example:
Our Christmas memory | A little moment I want you to remember.`);
  });

  bot.onText(/^\/newphoto(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'image');
    send(message.chat.id, 'PHOTO UPLOAD ♡\n\nNow send me the photo. Add a caption like this:\nTitle | Description\n\nExample:\nA sunny afternoon | One of my favorite little moments.\n\nSend /cancel if you change your mind.');
  });

  bot.onText(/^\/newphotos(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'bulk_image');
    send(message.chat.id, 'BULK PHOTO UPLOAD ♡\n\nSend your photos together as one Telegram album (up to 10 photos). Add this caption to the first photo:\nTitle | Description\n\nEvery photo in that album will use the same title and description.\n\nExample:\nLittle things I wanted to keep | A few photos I wanted to share with you.\n\nSend /cancel if you change your mind.');
  });

  bot.onText(/^\/newanimation(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'animation');
    send(message.chat.id, 'ANIMATION UPLOAD ✧\n\nNow send your .html file as a document. Add a caption like this:\nTitle | Description\n\nExample:\nA little rose garden | A tiny surprise made just for you.\n\nSend /cancel to stop.');
  });

  bot.onText(/^\/cancel(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.delete(String(message.from.id));
    for (const [key, album] of photoAlbums) {
      if (String(album.userId) === String(message.from.id)) { clearTimeout(album.timer); photoAlbums.delete(key); }
    }
    send(message.chat.id, 'Upload cancelled. Nothing was added.');
  });

  bot.onText(/^\/newletter(?:@\w+)?$/, message => {
    if (!adminOnly(message)) return;
    pending.set(String(message.from.id), 'letter_title');
    send(message.chat.id, '♡ LET’S WRITE A LETTER\n\nFirst, send the letter title.\nExample: A little note for your day\n\nYou will send the letter text in the next message. Use /cancel anytime.');
  });

  bot.onText(/^\/saveletter(?:@\w+)?$/, async message => {
    if (!adminOnly(message)) return;
    const user = String(message.from.id);
    const draft = letterDrafts.get(user);
    if (!draft || pending.get(user) !== 'letter_body') return send(message.chat.id, 'There is no letter draft to save. Start with /newletter.');
    if (draft.body.trim().length < 2) return send(message.chat.id, 'Your letter is still empty. Send some words before saving.');
    try {
      const result = await db.collection('letters').insertOne({ title: draft.title, body: draft.body, signature: 'with love, always ♡', dateLabel: new Date().toLocaleDateString('en', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' }), createdAt: new Date(), createdBy: user });
      publishUpdate({ collection: 'letters', action: 'insert' });
      pending.delete(user); letterDrafts.delete(user);
      send(message.chat.id, `YOUR LETTER IS SAVED ♡\n\n${draft.title}\n\nIt is now on the Letters for You section of your website.\nLetter ID: ${result.insertedId}\n\nWrite another anytime with /newletter.`);
    } catch { send(message.chat.id, 'I could not save your letter. Please try /saveletter again.'); }
  });

  bot.onText(/^\/letters(?:@\w+)?$/, async message => {
    if (!adminOnly(message)) return;
    try {
      const letters = await db.collection('letters').find({}, { projection: { title: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(30).toArray();
      if (!letters.length) return send(message.chat.id, 'No letters yet. Start one with /newletter ♡');
      for (const letter of letters) {
        await send(message.chat.id, `♡ ${letter.title}\n${letter.createdAt ? new Date(letter.createdAt).toLocaleDateString('en', { timeZone: 'Asia/Manila' }) : ''}`, {
          reply_markup: { inline_keyboard: [[{ text: '🗑 Delete this letter', callback_data: `dl:${letter._id}` }]] }
        });
      }
    } catch { send(message.chat.id, 'I could not load your letters. Please try again.'); }
  });

  bot.onText(/^\/deleteletter(?:@\w+)?\s+([a-f\d]{24})$/i, async (message, match) => {
    if (!adminOnly(message)) return;
    try {
      const result = await db.collection('letters').deleteOne({ _id: new ObjectId(match[1]) });
      send(message.chat.id, result.deletedCount ? 'Letter deleted. ♡' : 'Letter not found. Use /letters to see your saved letters.');
    } catch { send(message.chat.id, 'Could not delete that letter.'); }
  });

  bot.on('callback_query', async query => {
    const data = String(query.data || '');
    if (!isAdmin(query.from.id)) {
      await bot.answerCallbackQuery(query.id, { text: 'Admin only.' });
      return;
    }
    if (data.startsWith('x:')) {
      await bot.answerCallbackQuery(query.id, { text: 'Kept safe. ♡' });
      return bot.editMessageText('Kept safe. Nothing was deleted. ♡', { chat_id: query.message.chat.id, message_id: query.message.message_id });
    }
    const match = data.match(/^(dg|dl|cg|cl):([a-f\d]{24})$/i);
    if (!match) return bot.answerCallbackQuery(query.id);
    const [, action, id] = match;
    const collection = action.toLowerCase().endsWith('l') ? 'letters' : 'gallery';
    const isLetter = collection === 'letters';
    try {
      if (action === 'dg' || action === 'dl') {
        const item = await db.collection(collection).findOne({ _id: new ObjectId(id) });
        if (!item) {
          await bot.answerCallbackQuery(query.id, { text: 'Already deleted or not found.' });
          return bot.editMessageText('This item is no longer available.', { chat_id: query.message.chat.id, message_id: query.message.message_id });
        }
        await bot.answerCallbackQuery(query.id);
        return bot.editMessageText(`Delete this ${isLetter ? 'letter' : item.type === 'image' ? 'photo' : 'animation'}?\n\n${item.title}\n\nThis cannot be undone.`, {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          reply_markup: { inline_keyboard: [[{ text: 'Yes, delete it', callback_data: `${isLetter ? 'cl' : 'cg'}:${id}` }, { text: 'Keep it', callback_data: `x:${id}` }]] }
        });
      }
      if (action === 'cg' || action === 'cl') {
        const item = await db.collection(collection).findOne({ _id: new ObjectId(id) });
        if (!item) {
          await bot.answerCallbackQuery(query.id, { text: 'Already deleted.' });
          return bot.editMessageText('This item was already deleted.', { chat_id: query.message.chat.id, message_id: query.message.message_id });
        }
        await db.collection(collection).deleteOne({ _id: item._id });
        publishUpdate({ collection, action: 'delete' });
        if (!isLetter && item.fileId) await bucket.delete(item.fileId).catch(() => {});
        await bot.answerCallbackQuery(query.id, { text: 'Deleted successfully.' });
        return bot.editMessageText(`Deleted: ${item.title} ♡`, { chat_id: query.message.chat.id, message_id: query.message.message_id });
      }
    } catch {
      await bot.answerCallbackQuery(query.id, { text: 'Could not complete that action. Try again.' });
    }
  });

  bot.on('text', async message => {
    if (!isAdmin(message.from.id) || !message.text || message.text.startsWith('/')) return;
    const user = String(message.from.id);
    const mode = pending.get(user);
    if (mode === 'letter_title') {
      const title = cleanText(message.text, 100);
      if (!title) return send(message.chat.id, 'Please send a title with at least one character.');
      letterDrafts.set(user, { title, body: '' });
      pending.set(user, 'letter_body');
      return send(message.chat.id, 'Beautiful. ♡ Send your letter text now. You can send it across multiple messages. When you are finished, send /saveletter.');
    }
    if (mode === 'letter_body') {
      const draft = letterDrafts.get(user);
      if (!draft) { pending.delete(user); return send(message.chat.id, 'Your draft expired. Start again with /newletter.'); }
      const part = String(message.text).trim();
      if (!part) return send(message.chat.id, 'That message was empty. Send the next part of your letter.');
      if (draft.body.length + part.length + 1 > 12000) return send(message.chat.id, 'This letter has reached the 12,000 character limit. Send /saveletter to publish it.');
      draft.body += `${draft.body ? '\n\n' : ''}${part}`;
      return send(message.chat.id, `Added to your letter. ♡\nCurrent length: ${draft.body.length} characters.\nSend another part or /saveletter when finished.`);
    }
  });

  bot.onText(/^\/list(?:@\w+)?$/, async message => {
    if (!adminOnly(message)) return;
    try {
      const items = await db.collection('gallery').find({}, { projection: { title: 1, type: 1, description: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(30).toArray();
      if (!items.length) return send(message.chat.id, 'Your gallery is still waiting for its first memory. ♡');
      for (const item of items) {
        const label = item.type === 'image' ? '📷 Photo' : '✨ Animation';
        await send(message.chat.id, `${label}\n${item.title}\n${item.description || 'No description.'}`, {
          reply_markup: { inline_keyboard: [[{ text: '🗑 Delete this item', callback_data: `dg:${item._id}` }]] }
        });
      }
    } catch { send(message.chat.id, 'I could not load the gallery list. Please try again.'); }
  });

  bot.onText(/^\/delete(?:@\w+)?\s+([a-f\d]{24})$/i, async (message, match) => {
    if (!adminOnly(message)) return;
    try {
      const item = await db.collection('gallery').findOne({ _id: new ObjectId(match[1]) });
      if (!item) return send(message.chat.id, 'Item not found. Use /list to see your saved items.');
      await db.collection('gallery').deleteOne({ _id: item._id });
      publishUpdate({ collection: 'gallery', action: 'delete' });
      await bucket.delete(item.fileId).catch(() => {});
      send(message.chat.id, `Deleted “${item.title}”.`);
    } catch { send(message.chat.id, 'Delete failed. Please try again.'); }
  });

  async function savePhotoAlbum(chatId, userId, messages) {
    const ordered = messages.sort((a, b) => a.message_id - b.message_id);
    const captionMessage = ordered.find(item => item.caption) || ordered[0];
    const details = parseCaption(captionMessage.caption, 'A little memory');
    let saved = 0;
    const failures = [];
    for (const message of ordered) {
      try {
        const photo = message.photo[message.photo.length - 1];
        const buffer = await downloadTelegramFile(photo.file_id);
        await addEntry(buffer, `photo-${Date.now()}-${message.message_id}.jpg`, 'image/jpeg', 'image', details.title, details.description, userId);
        saved++;
      } catch (error) {
        failures.push(error.message || `Photo ${message.message_id} failed`);
      }
    }
    pending.delete(String(userId));
    const failureText = failures.length ? `\n\n${failures.length} photo(s) could not be uploaded:\n${failures.slice(0, 3).join('\n')}` : '';
    send(chatId, `BULK PHOTO UPLOAD COMPLETE ♡\n\n${saved} of ${ordered.length} photo(s) saved\nTitle: ${details.title}\nDescription: ${details.description || 'No description added.'}\n\nAll saved photos now use the same title and description.${failureText}`);
  }

  bot.on('photo', async message => {
    if (!isAdmin(message.from.id)) return;
    const userId = String(message.from.id);
    const mode = pending.get(userId);
    if (mode && mode !== 'image' && mode !== 'bulk_image') return send(message.chat.id, 'You started another upload. Finish it first or use /cancel.');
    if (mode === 'bulk_image' && message.media_group_id) {
      const key = `${message.chat.id}:${message.media_group_id}`;
      let album = photoAlbums.get(key);
      if (!album) {
        album = { messages: [], timer: null, chatId: message.chat.id, userId: message.from.id };
        photoAlbums.set(key, album);
      }
      if (!album.messages.some(item => item.message_id === message.message_id)) album.messages.push(message);
      if (album.timer) clearTimeout(album.timer);
      album.timer = setTimeout(async () => {
        photoAlbums.delete(key);
        await savePhotoAlbum(album.chatId, album.userId, album.messages);
      }, 6000);
      return;
    }
    try {
      const photo = message.photo[message.photo.length - 1];
      const buffer = await downloadTelegramFile(photo.file_id);
      const details = parseCaption(message.caption, 'A little memory');
      const id = await addEntry(buffer, `photo-${Date.now()}.jpg`, 'image/jpeg', 'image', details.title, details.description, message.from.id);
      pending.delete(userId);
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

app.get('/api/letters', async (req, res) => {
  try { const letters = await db.collection('letters').find({}, { projection: { body: 1, title: 1, signature: 1, dateLabel: 1, createdAt: 1 } }).sort({ createdAt: -1 }).toArray(); res.json(letters.map(letter => ({ ...letter, _id: String(letter._id) }))); }
  catch { res.status(500).json({ error: 'Could not load letters.' }); }
});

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
  const fileId = asObjectId(item.fileId);
  if (!fileId) return res.sendStatus(404);
  res.set('Content-Type', item.contentType || 'image/jpeg');
  res.set('Cache-Control', 'public, max-age=86400');
  const stream = bucket.openDownloadStream(fileId);
  stream.on('error', () => { if (!res.headersSent) res.sendStatus(404); else res.destroy(); });
  stream.pipe(res);
});

app.get('/watch/:id', async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
  const item = await db.collection('gallery').findOne({ _id: new ObjectId(req.params.id), type: 'animation' });
  if (!item) return res.sendStatus(404);
  const fileId = asObjectId(item.fileId);
  if (!fileId) return res.sendStatus(404);
  res.type('html');
  res.set('X-Content-Type-Options', 'nosniff');
  const stream = bucket.openDownloadStream(fileId);
  stream.on('error', () => { if (!res.headersSent) res.sendStatus(404); else res.destroy(); });
  stream.pipe(res);
});

async function main() {
  if (!config.mongoUri || config.mongoUri.startsWith('PASTE_')) throw new Error('Add your new MongoDB connection string in config.js.');
  await client.connect();
  db = client.db(config.databaseName);
  bucket = new GridFSBucket(db, { bucketName: 'galleryFiles' });
  try {
    changeStream = db.watch([{ $match: { operationType: { $in: ['insert', 'update', 'replace', 'delete'] } } }]);
    changeStream.on('change', change => publishUpdate({ collection: change.ns?.coll || 'content', action: change.operationType }));
    changeStream.on('error', error => console.error('Live database updates unavailable; browser polling remains enabled:', error.message));
  } catch (error) {
    console.error('Could not start database live updates; browser polling remains enabled:', error.message);
  }
  await db.collection('gallery').createIndex({ createdAt: -1 });
  await db.collection('letters').createIndex({ createdAt: -1 });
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
