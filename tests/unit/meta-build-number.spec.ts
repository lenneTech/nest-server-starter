/**
 * GET /meta reports the build number and the version people read (nest-server 12.14.0+).
 *
 * The image carries `APP_VERSION_BUILD`, the CI pipeline counter (passed by the deploy pipeline, e.g. the
 * lt-monorepo CI on TurboOps). `MetaService` then answers `build` and `version` as
 * `<Major>.<Minor>.<Build>`, Major.Minor from `src/meta.json`, through the framework helpers, so
 * `/meta` and the `/health-check` build indicator always agree. Without a usable build number the
 * answer is the one from before: no `build`, `version` as in `src/meta.json`.
 */
import { ConfigService, DEFAULT_BUILD_ENV } from '@lenne.tech/nest-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import metaData from '../../src/meta.json' with { type: 'json' };
import { MetaService } from '../../src/server/modules/meta/meta.service.js';

describe('MetaService build number (GET /meta)', () => {
  const original = process.env[DEFAULT_BUILD_ENV];
  const [major, minor] = metaData.version.split('.');

  function metaService(): MetaService {
    return new MetaService({ config: { env: 'test' } } as unknown as ConfigService);
  }

  beforeEach(() => {
    delete process.env[DEFAULT_BUILD_ENV];
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env[DEFAULT_BUILD_ENV];
    } else {
      process.env[DEFAULT_BUILD_ENV] = original;
    }
  });

  it('reports the build number and composes <Major>.<Minor>.<Build> from src/meta.json', async () => {
    process.env[DEFAULT_BUILD_ENV] = '1875';
    const meta = await metaService().get();
    expect(meta.build).toBe('1875');
    expect(meta.version).toBe(`${major}.${minor}.1875`);
  });

  it('keeps the meta.json version and reports no build without a build number', async () => {
    const meta = await metaService().get();
    expect(meta.build).toBeUndefined();
    expect(meta.version).toBe(metaData.version);
  });

  it('ignores a build value that is not a plain number', async () => {
    process.env[DEFAULT_BUILD_ENV] = '12a';
    const meta = await metaService().get();
    expect(meta.build).toBeUndefined();
    expect(meta.version).toBe(metaData.version);
  });
});
