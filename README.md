# Boonkaar system

The private app that connects WhatsApp, Shopify, Delhivery and social media for Boonkaar.

| Folder or file | What it holds |
|---|---|
| `src/stock.ts` | The stock rules. Every size is counted separately |
| `src/shopify.ts` | The connection to the Shopify store |
| `src/shopify-webhook.ts` | Receives order alerts from Shopify and checks they are genuine |
| `src/orders.ts` | What each order, cancellation or return does to the stock |
| `src/worker.ts` | Sends stock changes to Shopify and tries again if it is down |
| `src/compare.ts` | Checks that the website and the stock register agree |
| `src/site-pages.ts` | Puts the approved information pages, kept in `pages/`, on the website |
| `src/shop-page.ts` | The owner's private phone page for shop sales and new stock |
| `src/check-products.ts` | Points out prices and lengths that look like typing mistakes |
| `src/edit-product.ts` | The part of that page for changing a product's price and stock |
| `src/new-product.ts` | The pages where the owner adds a product, checks the preview and approves it |
| `src/whatsapp.ts`, `src/whatsapp-webhook.ts` | Sends to and receives from the owner's WhatsApp |
| `src/understand.ts` | Reads what a message asks for, by fixed rules |
| `src/assistant.ts` | Answers the owner and asks for a Yes before changing stock |
| `src/listings.ts` | Adds approved products to Shopify as hidden drafts, and shows them once `showOnWebsite` is set |
| `listings/` | One folder for each product the owner has approved |
| `src/colours.ts` | Shows the same design in other colours together. Every colour is its own product |
| `src/length.ts` | Fabric sold by length. One piece of stock is 10 cm |
| `src/categories.ts` | The website categories and which product tags fill them |
| `theme/` | The design of the website, uploaded to Shopify as a ZIP file |
| `src/app.ts` | The status page and health checks |
| `migrations/` | The database structure, applied in number order |
| `test/` | Automatic checks of the rules |
| `render.yaml` | What the server host should create |

Secret keys never go in these files. They belong on Render's Environment page.

Stock sync is off unless `STOCK_SYNC` is `on`. Switching it on makes the app register for the
real store's order alerts and change its stock counts.

## For developers

Needs Node 22 and PostgreSQL. The tests wipe their database, whose name must end in `_test`.

```
npm ci
TEST_DATABASE_URL=postgres://localhost/boonkaar_test npm test
npm run typecheck
npm run build && DATABASE_URL=... npm run migrate && DATABASE_URL=... npm start
```
