# For You, With Love

A responsive romantic gallery with separate photo and HTML-animation sections, MongoDB GridFS storage, and a Telegram admin bot.

## Setup

1. Install Node.js 18 or newer.
2. Open `config.js` and enter your rotated MongoDB connection string, Telegram bot token, and numeric Telegram user ID.
3. Run `npm install`.
4. Run `npm start`.
5. Open `http://localhost:3000`.

## Telegram bot

Send `/start` to your bot, then use `/help` for the command guide.

- `/newphoto` starts a guided single-photo upload.
- `/newphotos` starts a bulk photo upload. Send up to 10 photos together as one Telegram album and add `Title | Description` as the caption on the first photo; every photo in the album receives the same title and description.
- `/newanimation` starts a guided HTML upload.
- `/list` displays saved gallery entries and IDs.
- `/delete ID` deletes an entry by its ID.
- `/cancel` cancels the current upload flow.

You can also send a photo directly with a caption or an `.html` document with a caption. Use `Title | Description` in the first caption line. The bot only accepts uploads and management commands from IDs listed in `adminTelegramIds`.

Uploaded photos are shown in the Photo Memories section. HTML files are shown separately in the Animations section and open in their own viewer. Files and gallery metadata are stored in MongoDB GridFS and the `gallery` collection.

## Security

Keep `config.js` private and never commit it to a public repository. Rotate any database password or bot token that has been exposed. Use a strong MongoDB database user with access only to the intended database. The HTML animation viewer is sandboxed in the browser, but only upload HTML files you trust.
