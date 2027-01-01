# Pantry Index

A pantry tracker and recipe book that tells you what you're missing before you cook. It runs in the browser and can be added to your home screen.

## Features
- **Pantry:** track items in grams or pieces, grouped by category, with search and bulk delete
- **Recipes:** food and drink recipes, plus a list of what you can make now
- **Cook:** pick dishes and servings; marking one cooked deducts its ingredients
- **Groceries:** one combined list of only what's missing, with copy and share
- **Jar indicators:** see at a glance how much you have against what you need
- **AI import:** turn pasted text, links or photos into a recipe you can review (optional)
- **Backup:** export and import your data
- **Walkthrough, day and night modes, offline use**

## Install on iPhone
1. Open the app link in Safari
2. Tap **Share → Add to Home Screen**

On Android, open it in Chrome and choose **Add to Home screen** from the menu.

## How to use
1. Add what you have in **Pantry**
2. Save a recipe in **Recipes**
3. Plan it in **Cook**
4. Buy what's listed in **Groceries** and tap **Bought**
5. Tap **Mark Cooked** when you're done. This can't be undone

## AI import setup
1. Create a Gemini API key in Google AI Studio
2. In **Settings**, paste the key, tap **Save Key**, then load the models

Your key stays on your device and is left out of backups. Never commit it to this repo. On the free tier, Google may use what you submit to improve its products. AI import needs internet.

## Your data
Data is stored only in your browser. There are no accounts and no syncing between devices. Export a backup regularly, especially before clearing browser data or removing the app. To move devices, export on one and import on the other.

## Development
Plain HTML, CSS and JavaScript with no build step, hosted on GitHub Pages.

| File | Purpose |
|---|---|
| `index.html`, `styles.css` | Layout and look |
| `app.js` | Screens and interactions |
| `db.js` | Storage (IndexedDB) |
| `logic.js` | Grocery and cooking calculations |
| `ai.js` | Gemini recipe import |
| `sw.js`, `manifest.json` | Offline use and installation |
| `tests.html` | Calculation checks |

When you change any app file, raise `CACHE_NAME` in `sw.js` so devices receive the update.
