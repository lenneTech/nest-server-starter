import {
  buildCorsConfig,
  CoreAuthModel,
  CorePersistenceModel,
  CoreUserModel,
  FilterArgs,
  handleFatalBootstrapError,
  HttpExceptionLogFilter,
  installGracefulShutdown,
  installProcessDiagnostics,
  isCookiesEnabled,
  isCorsDisabled,
  serverDisplayUrl,
  setupSwagger,
  throttlerResponseHeaders,
} from '@lenne.tech/nest-server';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { exec } from 'child_process';
import compression from 'compression';
import cookieParser from 'cookie-parser';

// #region rest
import packageJson from '../package.json' with { type: 'json' };
// #endregion rest
import envConfig from './config.env.js';
// #region rest
import { PersistenceModel } from './server/common/models/persistence.model.js';
// #endregion rest
import { User } from './server/modules/user/user.model.js';
import { ServerModule } from './server/server.module.js';

/**
 * Preparations for server start
 */
async function bootstrap() {
  // Make the exit reason diagnosable: log unhandled rejections without crashing, log uncaught
  // exceptions before the restart, and label external termination signals so a silent
  // "app crashed" always has a reason. See process-diagnostics.ts for the rationale.
  installProcessDiagnostics();

  // Create a new server based on express
  const server = await NestFactory.create<NestExpressApplication>(
    // Include server module, with all necessary modules for the project
    ServerModule,
  );

  // Log exceptions
  if (envConfig.logExceptions) {
    server.useGlobalFilters(new HttpExceptionLogFilter());
  }

  // Compression (gzip)
  if (envConfig.compression) {
    let envCompressionOptions = {};
    if (typeof envConfig.compression === 'object') {
      envCompressionOptions = envConfig.compression;
    }
    const compressionOptions = {
      // Only content types that gain from it (JSON, GraphQL, text, SSE, SVG): the package's own
      // filter. JPEG, PNG, PDF and ZIP downloads are compressed already; gzipping them again only
      // costs CPU per download, which adds up under many parallel downloads.
      filter: compression.filter,
      threshold: 0,
      ...envCompressionOptions,
    };
    server.use(compression(compressionOptions));
  }

  // Cookie handling (enabled by default since nest-server 11.25.0).
  // Sign cookies with jwt.secret → betterAuth.secret fallback chain so
  // signed cookies (req.signedCookies) verify correctly in IAM-only mode.
  const cookiesEnabled = isCookiesEnabled(envConfig.cookies);
  if (cookiesEnabled) {
    const betterAuthSecret = typeof envConfig.betterAuth === 'object' ? envConfig.betterAuth?.secret : undefined;
    const cookieSecret = envConfig.jwt?.secret || betterAuthSecret;
    server.use(cookieSecret ? cookieParser(cookieSecret) : cookieParser());
  }

  // Asset directory
  server.useStaticAssets(envConfig.staticAssets.path, envConfig.staticAssets.options);

  // Templates directory
  server.setBaseViewsDir(envConfig.templates.path);
  server.setViewEngine(envConfig.templates.engine);

  // CORS (unified across REST, GraphQL, and BetterAuth via buildCorsConfig).
  // - cors: false → fully disabled (no headers)
  // - origins resolvable via appUrl/baseUrl/allowedOrigins → restricted credentialed CORS, with cookies off
  //   (cookies: false, Bearer tokens) too since nest-server 12.7.0
  // - cookies disabled and no origin resolvable → permissive enableCors() without credentials, which still exposes the
  //   rate limit headers of `throttler` (Retry-After, X-RateLimit-*) to an app on another origin (nest-server 12.12.1)
  if (!isCorsDisabled(envConfig.cors)) {
    const corsOptions = buildCorsConfig(envConfig);
    if (Object.keys(corsOptions).length > 0) {
      server.enableCors(corsOptions);
    } else if (!cookiesEnabled) {
      server.enableCors({ exposedHeaders: throttlerResponseHeaders(envConfig.throttler) });
    }
  }

  // #region rest
  // Swagger documentation. setupSwagger() reads security, API-token scopes and the tenant header from
  // the same decorators the guards read, so "Authorize" applies to every route and the document cannot
  // drift from what the server enforces. `apiTokenView: true` adds a document with only the routes an
  // API token may call (UI /swagger-api-tokens). Since nest-server 12.7.0 it mounts nothing outside local, ci and
  // e2e unless `swagger: true` (NSC__SWAGGER=true): a deployed stage answers 404 on /swagger and /api-docs-json.
  setupSwagger(server, {
    description: 'API lenne.Tech Nest Server Starter',
    documentOptions: {
      extraModels: [CoreUserModel, CoreAuthModel, User, PersistenceModel, CorePersistenceModel, FilterArgs],
    },
    title: 'Nest Server Starter API',
    version: packageJson.version,
  });
  // #endregion rest

  // Set global prefix (if server runs in subdirectory, e.g. /api)
  // server.setGlobalPrefix('api');

  // Drain the event loop on SIGTERM/SIGINT so the process actually exits.
  //
  // This is load-bearing in a container, where `docker-entrypoint.sh` runs node under `exec` and it
  // therefore becomes PID 1. A PID-namespace init is SIGNAL_UNKILLABLE: a userspace signal whose
  // disposition is the default is silently discarded by the kernel, so re-raising is a no-op there.
  // Meanwhile the listening HTTP server keeps the event loop non-empty, so nothing exits on its own
  // and `docker stop` waits out its full grace period before SIGKILL — dropping in-flight requests
  // and skipping every onModuleDestroy(). enableShutdownHooks() is what closes the app and drains
  // the loop; installProcessDiagnostics() then correctly defers to it instead of re-raising.
  //
  // installGracefulShutdown() IS enableShutdownHooks() when no `shutdownDelayMs` is configured.
  // With one, it additionally keeps the instance fully healthy for that long BEFORE close() is
  // entered, so a load balancer can finish deregistering while requests still land on a healthy
  // process. A NestJS lifecycle hook cannot do that: every one of them already runs inside close(),
  // after the modules are destroyed. Do NOT keep enableShutdownHooks() next to this call — Nest
  // would register its own listener for the same signals and close the app in parallel with the
  // wait, so the delay would silently never happen.
  installGracefulShutdown(server);

  // Start server on configured port
  await server.listen(envConfig.port, envConfig.hostname);
  console.debug(`Server started at ${await serverDisplayUrl(server)}`);

  // Run command after server init
  if (envConfig.execAfterInit) {
    // stdout is deliberately discarded: only a failure of the post-init command is worth a log line.
    exec(envConfig.execAfterInit, (error, _stdout, stderr) => {
      if (error) {
        console.error(`error: ${error.message}`);
        return;
      }

      if (stderr) {
        console.error(`stderr: ${stderr}`);
        return;
      }
    });
  }
}

// Start server. A rejection here is a fatal startup failure (e.g. port already in use, DB
// unreachable) — surface it and exit rather than let it become a silent unhandledRejection
// that leaves a zombie process "alive" but listening on nothing.
bootstrap().catch(handleFatalBootstrapError);
