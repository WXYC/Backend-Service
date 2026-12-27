// `instrument.ts` is loaded via `node --import` (see package.json `start`
// script), not statically imported here, so Sentry's auto-instrumentation
// runs before `express` is loaded into the module graph.
import { createExpressErrorMiddleware, getErrorReporter, requestScopeMiddleware } from '@wxyc/observability';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { parse as parse_yaml } from 'yaml';
import swaggerContent from './app.yaml';
import { dj_route } from './routes/djs.route.js';
import { flowsheet_route } from './routes/flowsheet.route.js';
import { labels_route } from './routes/labels.route.js';

import { library_route } from './routes/library.route.js';
import { schedule_route } from './routes/schedule.route.js';
import { events_route } from './routes/events.route.js';
import { request_line_route } from './routes/requestLine.route.js';
import { config_route } from './routes/config.route.js';
import { feature_access_route } from './routes/feature-access.route.js';
import { internal_route } from './routes/internal.route.js';
import { internalBansRoute } from './routes/internal-bans.route.js';
import { internalSlackModeratorsRoute } from './routes/internal-slack-moderators.route.js';
import { internalListenerRequestsRoute } from './routes/internal-listener-requests.route.js';
import { ses_events_route } from './routes/ses-events.route.js';
import { proxy_route } from './routes/proxy.route.js';
import { playlist_route } from './routes/playlist.route.js';
import { concerts_route } from './routes/concerts.route.js';
import { specialty_shows_route } from './routes/specialty-shows.route.js';
import { album_reviews_route } from './routes/album-reviews.route.js';
import { digital_archive_route } from './routes/digital-archive.route.js';
import { intake_route } from './routes/intake.route.js';
import { reviews_route } from './routes/reviews.route.js';
import { fcc_notes_route } from './routes/fcc-notes.route.js';
import { reconcileCatalogExportFlag } from './services/catalog-export-flag-reconcile.service.js';
import { buildCorsMiddleware } from './middleware/cors.js';
import { startAlbumPlaysRefresh, stopAlbumPlaysRefresh } from './services/album-plays-refresh.service.js';
import {
  startAlbumPopularityRefresh,
  stopAlbumPopularityRefresh,
} from './services/album-popularity-refresh.service.js';
import { startCdcDispatcher, shutdownCdcDispatcher } from './services/cdc/index.js';
import { setupMetadataBroadcast } from './services/metadata-broadcast/index.js';
import { startSseMetrics, stopSseMetrics } from './services/sse/sse-metrics.js';
import { serverEventsMgr } from './utils/serverEvents.js';
import { startRotationTracksCacheWarm } from './services/rotation-tracks-cache-warm.service.js';
import { startPeriodicEmit, stopPeriodicEmit } from './services/observability/cache-stats.js';
import { proxyCachesForPeriodicEmit } from './controllers/proxy.controller.js';
import { libraryServiceCachesForPeriodicEmit } from './services/library.service.js';
import { drainInFlightEnrichments } from './services/metadata/enrichment.service.js';
import { warmFeatureAccess } from './config/featureAccess.js';
import { checkDatabase } from './services/health/database-check.js';
import { shutdownServicesPostHogClient } from './utils/posthog.js';
import { activeShow } from './middleware/checkActiveShow.js';
import errorHandler from './middleware/errorHandler.js';
import { shouldCaptureExpressError } from './middleware/sentryErrorFilter.js';
import { isWxycError } from './utils/error.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { responseMetricsMiddleware } from './middleware/responseMetrics.js';
import { requirePermissions } from '@wxyc/authentication';
import { closeDatabaseConnection } from '@wxyc/database';
import type { HealthCheckResponse } from '@wxyc/shared/dtos';

const port = process.env.PORT || 8080;
const app = express();

app.set('trust proxy', true);

//Interpret parse json into js objects
app.use(express.json());

// Gives each request its own reporter scope, so request_id and breadcrumbs stay with their request (BS#3409).
// After the body parser (its stream callbacks run outside the scope) and before requestIdMiddleware, which tags.
app.use(requestScopeMiddleware);

// Cross-service request correlation
app.use(requestIdMiddleware);

// CloudWatch metric for flowsheet mutation 4xx (replacement signal post-#691).
// Mounted before routes so its `res.on('finish')` listener attaches for every
// request — route handlers normally end the response with `res.json(...)`
// without calling `next()`, so a late mount never observes their status. The
// filter inside the listener keeps emission scoped to mutation routes only.
app.use(responseMetricsMiddleware);

// CORS. Two contracts on one mount — see apps/backend/middleware/cors.ts.
// Fails closed when FRONTEND_SOURCE is unset (BS#1107): the old `|| '*'`
// fallback combined with `credentials: true` reflected any request origin with
// Access-Control-Allow-Credentials, so a deploy that forgot the env var
// silently allowed credentialed cross-origin calls from the open web.
// PUBLIC_READ_ORIGINS (BS#2061) additionally grants the public wxyc.org pages
// a credential-LESS read of the three anonymous flowsheet routes.
app.use(buildCorsMiddleware());

// Serve documentation
const swaggerDoc = parse_yaml(swaggerContent);
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc));

// Public configuration endpoint (unauthenticated)
app.use('/config', config_route);

// Proxy endpoints for iOS app (anonymous auth + rate limiting)
app.use('/proxy', proxy_route);

// Enriched playlist proxy (unauthenticated, matches tubafrenzy path)
app.use('/playlists', playlist_route);

// On Tour concerts feed (anonymous auth, pure DB read) — BS#1603
app.use('/concerts', concerts_route);

// The signed-in account's audience and access per feature (any verified token) — BS#3530. Gates: routes/feature-access.route.ts.
app.use('/feature-access', feature_access_route);

// Public specialty-show catalog (unauthenticated, five-minute cache)
app.use('/specialty-shows', specialty_shows_route);

// Form-review archive read (role-gated `album_reviews:read`, pure DB read) — ADR 0011.
// Gate and consent posture: routes/album-reviews.route.ts.
app.use('/album-reviews', album_reviews_route);

// Digital-archive playback manifest (role-gated `digital_archive:listen`,
// flag-gated `DIGITAL_ARCHIVE_STREAMING_ENABLED`) — BS#2320.
// Gate and 403/404 posture: routes/digital-archive.route.ts +
// controllers/digital-archive.controller.ts.
app.use('/digital-archive', digital_archive_route);

// DJ album-review intake: log, list by effective state, get, patch, delete
// (role-gated `reviews:*`) — BS#2796. Gates: routes/intake.route.ts.
app.use('/intake', intake_route);

// In-app reviews: create and edit a draft (role-gated `reviews:write`) — BS#2802. Gates: routes/reviews.route.ts.
app.use('/reviews', reviews_route);

// FCC notes on the record: report and list (role-gated `reviews:write` / `reviews:read`) — BS#2862. Gates: routes/fcc-notes.route.ts.
app.use('/fcc-notes', fcc_notes_route);

// Business logic routes
app.use('/labels', labels_route);

app.use('/library', library_route);

app.use('/flowsheet', flowsheet_route);

app.use('/djs', dj_route);

app.use('/request', request_line_route);

app.use('/schedule', schedule_route);

app.use(
  '/events',
  (req, res, next) => {
    // no global timeout on these long lived connections
    // SSE logic handles timeouts itself
    res.setTimeout(0);
    next();
  },
  events_route
);

//example for how to use te Cognito auth middleware
app.get('/testAuth', requirePermissions({ flowsheet: ['read'] }), async (req, res) => {
  res.json({ message: 'Authenticated!' });
});

// Liveness/readiness endpoint. Body conforms to HealthCheckResponse from
// @wxyc/shared (api.yaml v1.3.0 / @wxyc/shared v0.13.0); the shape is the
// cross-language contract owned by wxyc-fastapi and adopted here so every
// WXYC service exposes the same status enum + per-dependency `services`
// map. wxyc-canary checks `r.ok` only, so the body change is non-breaking
// for the alarm. See WXYC/Backend-Service#804.
//
// The DB probe itself is classified by `checkDatabase()` (BS#662, epic
// #665): a bare `catch {}` around `SELECT 1` used to collapse every
// failure — auth, timeout, connection refused — into the same hardcoded
// "unavailable" string, so an operator reading the response body couldn't
// tell why it was failing without pulling logs. `services.database` now
// carries the classified vocabulary (`auth-error | rate-limited |
// upstream-error | network-error | error`), mirroring LML's `/health`
// `discogs_api` probe (WXYC/library-metadata-lookup#226) so dashboards and
// smoke tests can pattern-match across both endpoints, plus a top-level
// `cause` with the underlying message. Status codes are unchanged (200/503).
app.get('/healthcheck', async (req, res) => {
  const result = await checkDatabase();
  if (result.status === 'ok') {
    const body: HealthCheckResponse = { status: 'healthy', services: { database: 'ok' } };
    res.json(body);
    return;
  }
  console.error(`[HEALTHCHECK] database check failed (${result.status}): ${result.cause}`);
  const body: HealthCheckResponse = {
    status: 'unhealthy',
    services: { database: result.status },
    cause: result.cause,
  };
  res.status(503).json(body);
});

// SNS subscriber for SES Configuration Set events (`ses-delivery-events-prod`
// topic). Auth is the SNS X.509 signature + pinned TopicArn; no shared key.
// Mounted before /internal so its route-scoped `express.text()` body parser
// owns these requests (SNS sends Content-Type: text/plain).
app.use('/internal/ses-events', ses_events_route);

// Internal endpoints (ETL sync notifications, key-authenticated)
app.use('/internal', internal_route);

// BS#1261 — request-line ban CRUD called by request-o-matic. Mounted as a
// sibling under /internal so the existing X-Internal-Key + ROM_INTERNAL_KEY
// pattern composes cleanly. Distinct router because the auth key differs:
// ROM_INTERNAL_KEY (this router) vs ETL_NOTIFY_KEY (the sibling).
app.use('/internal/banned-fingerprints', internalBansRoute);

// BS#2045 — Slack moderator roster read/replaced by request-o-matic's
// /request-mods modal. Same X-Internal-Key + ROM_INTERNAL_KEY gate and the
// same caller as the ban CRUD above, so it mounts as a sibling rather than
// carrying its own key.
app.use('/internal/slack-ban-moderators', internalSlackModeratorsRoute);

// BS#2662 — listener request create (before ROM posts to Slack) and the
// pre-filtered list behind `/reply`. Same X-Internal-Key + ROM_INTERNAL_KEY
// gate and the same caller as the two routers above, so it mounts as a sibling.
app.use('/internal/listener-requests', internalListenerRequestsRoute);

// PostHog's copy of what Sentry's expressIntegration captures, under the same predicate (BS#3409).
// errorHandler renders a WxycError at its own status and everything else as a 500.
app.use(
  createExpressErrorMiddleware({
    shouldCapture: shouldCaptureExpressError,
    statusOf: (error) => (isWxycError(error) ? error.statusCode : 500),
  })
);

app.use(errorHandler);

const server = app.listen(port, () => {
  console.log(`listening on port: ${port}!`);
  // Start the feature-flag poller now. A request never waits on a definitions fetch: until definitions load, the seam answers from the env fallback.
  warmFeatureAccess();
  startAlbumPlaysRefresh();
  startAlbumPopularityRefresh();
  startSseMetrics(() => serverEventsMgr.getClientCountByTopic());
  // LISTEN startup for the in-process CDC subscribers
  // (`setupMetadataBroadcast`, future consumers). The external `/cdc`
  // WebSocket fan-out that once shared this connection was removed with
  // its only consumer, the tubafrenzy reconciliation monitor (WXYC/wiki#92).
  void startCdcDispatcher().catch((err) => {
    console.error('startCdcDispatcher failed to start:', err);
    getErrorReporter().captureException(err, { tags: { subsystem: 'cdc' } });
  });
  // CDC handler: rebroadcasts terminal metadata UPDATEs as SSE
  // `liveFs:update` so dj-site stays in sync after the enrichment-worker
  // (BS#892) finalizes a row. Closes BS#893 + BS#628. Registers a handler
  // on the same per-process LISTEN connection.
  setupMetadataBroadcast();
  // One-shot warm of the rotation-tracks picker LRUs in
  // `library.service.ts`. Fire-and-forget — the walk shares the LML
  // semaphore with concurrent traffic, and the LRUs are process-local so
  // the work would otherwise have to happen on the first picker open per
  // row after every restart. See `services/rotation-tracks-cache-warm.service.ts`.
  startRotationTracksCacheWarm();
  // BS#2320: diff DIGITAL_ARCHIVE_STREAMING_ENABLED against its last-observed
  // value in catalog_export_flag_state and advance library_watermark on a
  // change — see the service doc comment for why a flag flip needs this and
  // why it belongs at startup (every flip already recreates the container).
  void reconcileCatalogExportFlag('DIGITAL_ARCHIVE_STREAMING_ENABLED').catch((err) => {
    console.error('reconcileCatalogExportFlag failed:', err);
    getErrorReporter().captureException(err, { tags: { subsystem: 'digital-archive' } });
  });
  // BS#989 (G6): once-per-minute cache-stats emit for the eight in-process
  // LRU caches (proxy.controller.ts's seven + library.service.ts's
  // track_search), projecting eviction pressure + current size onto a
  // "BackgroundJob" Sentry span even without a sampled request span. Safe
  // to call here (not before) — every cache-owning module is already fully
  // loaded by the time this listen callback runs, since Node resolves the
  // whole static import graph before executing any handler.
  startPeriodicEmit([...proxyCachesForPeriodicEmit(), ...libraryServiceCachesForPeriodicEmit()]);
});

// Strictly greater than the LML client's 30 s AbortController
// (`@wxyc/lml-client`, `shared/lml-client/src/index.ts`) so a slow LML lookup's
// catch path can flush a 200-with-fallback response inside the window instead
// of racing the socket teardown to a CORS-less 502.
server.setTimeout(35000);

// --- Memory monitoring ---

const MEMORY_LOG_INTERVAL = 5 * 60 * 1000; // 5 minutes
const memoryLogTimer = setInterval(() => {
  const usage = process.memoryUsage();
  console.log(
    `[memory] rss=${(usage.rss / 1024 / 1024).toFixed(1)}MB heap=${(usage.heapUsed / 1024 / 1024).toFixed(1)}/${(usage.heapTotal / 1024 / 1024).toFixed(1)}MB`
  );
}, MEMORY_LOG_INTERVAL);
memoryLogTimer.unref();

// --- Graceful shutdown ---

// 2 s matches the BS#905 proposal: bounded by the EC2 SIGTERM-to-SIGKILL
// grace window (10 s total above; 5 s before forced socket close), and long
// enough to let a healthy LML round-trip complete. Tuning this without also
// reducing the 5 s force-close timer below would just push the floor lower.
const ENRICHMENT_DRAIN_DEADLINE_MS = 2_000;

function shutdown(signal: string): void {
  console.log(`[shutdown] Received ${signal}, shutting down...`);
  stopAlbumPlaysRefresh();
  stopAlbumPopularityRefresh();
  stopSseMetrics();
  stopPeriodicEmit();
  void shutdownCdcDispatcher();
  // BS#905: observe enrichments abandoned mid-flight. Sentry captureMessage
  // fires only when at least one promise is still pending after the deadline,
  // so a clean shutdown stays silent. Drain happens in parallel with
  // server.close() — they don't depend on each other.
  const drained = drainInFlightEnrichments(ENRICHMENT_DRAIN_DEADLINE_MS).then((remaining) => {
    if (remaining > 0) {
      getErrorReporter().captureMessage(`Backend exiting with ${remaining} in-flight enrichment promise(s)`, {
        level: 'warning',
        tags: { subsystem: 'metadata', metric: 'in_flight_dropped' },
        extra: { remaining, signal, deadline_ms: ENRICHMENT_DRAIN_DEADLINE_MS },
      });
    }
  });
  server.close(() => {
    // Flush after the drain, so its captureMessage is delivered too; bounded, and never rejects (BS#3409).
    drained
      .catch(() => undefined)
      .then(() => Promise.all([getErrorReporter().flush(2_000), shutdownServicesPostHogClient(2_000)]))
      .then(() => closeDatabaseConnection())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
  setTimeout(() => {
    console.warn('[shutdown] Force closing remaining connections');
    server.closeAllConnections();
  }, 5_000).unref();
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
