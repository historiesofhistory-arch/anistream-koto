import app from "./app";
import { logger } from "./lib/logger";
import { startCatalogMirror } from "./lib/catalog-mirror";

// Default to 8080 in production (Docker / Render / Railway). In dev, the
// start script sets PORT=8080 explicitly anyway. Render/Railway auto-inject
// PORT for the container's external port, which we WANT to honour — so the
// override via env still works.
const rawPort = process.env["PORT"] ?? "8080";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // Catalog mirror (reanime-style resilience): seeds the mkSwr stores from
  // runtime/mirror/catalog.json (instant warm boot, serves last-known-good
  // through AniList outages) and refreshes the catalog surfaces on a timer.
  // Importing app already registered every store via routes/anime.ts.
  startCatalogMirror();
});
