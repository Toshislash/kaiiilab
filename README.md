# For You, With Love

A private romantic gallery built with Node.js, Express, MongoDB GridFS, and a Telegram admin bot.

## Setup

1. Install Node.js 18 or newer.
2. Open `config.js` and fill in your new MongoDB connection string, Telegram bot token, and your Telegram numeric user ID.
3. Run `npm install`.
4. Run `npm start`.
5. Open `http://localhost:3000`.

## Telegram admin bot

Create a bot with BotFather and put its token in `config.js`. Get your numeric Telegram user ID from a trusted user-ID bot and put it in `adminTelegramIds`.

Start the bot by sending `/start`.

- Send an `.html` document to publish an animation. Add a caption if you want a description.
- Send a photo with a caption to publish an image and its description.
- Send `/list` to see gallery entries and their IDs.
- Send `/delete ID` to remove an entry.

Only Telegram IDs listed in `adminTelegramIds` can upload or delete gallery content.

## Storage

Gallery metadata and uploaded file contents are stored in MongoDB. Files use GridFS, so uploads are not dependent on a local uploads folder. Keep your MongoDB credentials private and use a persistent host for the running Node.js app.

## Important

The MongoDB URI previously pasted into chat should be considered exposed. Reset that database user's password in MongoDB Atlas, then put the replacement URI in `config.js`. Do not commit `config.js` to a public GitHub repository.
