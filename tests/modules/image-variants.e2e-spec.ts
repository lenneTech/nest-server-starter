import { HttpExceptionLogFilter, TestHelper } from '@lenne.tech/nest-server';
import { Test, TestingModule } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';

import envConfig from '../../src/config.env.js';
import { imports, ServerModule } from '../../src/server/server.module.js';
import { openTestDb, type TestDb } from '../test-db.js';

/**
 * Stored images in the size a page shows them: `?w=` on the inherited download routes (`file.imageVariants` in
 * config.env.ts).
 *
 * The framework tests the conversion itself. This spec holds what the project adds: the feature is on, `sharp` is
 * installed and loads (without it the API answers with the original and only logs an error, which no page notices), and
 * `FileService.checkRights()` decides about a variant exactly as about the file.
 */
describe('Image variants (e2e)', () => {
  const FILENAME = `image-variants-${Math.random().toString(36).slice(2)}.jpg`;

  let app;
  let baseUrl: string;
  let db: TestDb;
  let fileId: string;
  let original: Buffer;
  let testHelper: TestHelper;
  const users: { cookie: string; id: string }[] = [];

  /** Sign up and sign in a user; resolves to the Cookie header of the session */
  async function createUser(): Promise<{ cookie: string; id: string }> {
    const random = Math.random().toString(36).slice(2);
    const email = `${random}@testusers.com`;
    const password = `${random}P1!`;
    await testHelper.rest('/iam/sign-up/email', {
      method: 'POST',
      payload: { email, name: `Test${random}`, password, termsAndPrivacyAccepted: true },
      statusCode: 201,
    });
    const { id } = await db.findUser({ email });
    await db.updateUser({ id }, { emailVerified: true, verified: true });
    const response = await testHelper.rest('/iam/sign-in/email', {
      method: 'POST',
      payload: { email, password },
      returnResponse: true,
      statusCode: 200,
    });
    const cookies = TestHelper.buildBetterAuthCookies(TestHelper.extractSessionToken(response));
    const cookie = Object.entries(cookies)
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join('; ');
    return { cookie, id };
  }

  /** Upload through TUS, which every API mode has. It records the uploader as the owner of the file. */
  async function upload(content: Buffer, filename: string, filetype: string, cookie: string): Promise<string> {
    const metadata = Object.entries({ filename, filetype })
      .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`)
      .join(',');
    const created = await fetch(`${baseUrl}/tus`, {
      headers: {
        Cookie: cookie,
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(content.length),
        'Upload-Metadata': metadata,
      },
      method: 'POST',
    });
    expect(created.status).toBe(201);
    const finished = await fetch(created.headers.get('location') as string, {
      body: new Uint8Array(content),
      headers: {
        'Content-Type': 'application/offset+octet-stream',
        Cookie: cookie,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
      },
      method: 'PATCH',
    });
    expect(finished.status).toBe(204);
    return finished.headers.get('x-file-id') as string;
  }

  const download = (path: string, cookie?: string) =>
    fetch(`${baseUrl}/files/${path}`, { headers: cookie ? { Cookie: cookie } : {} });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [...imports, ServerModule],
      providers: [{ provide: 'PUB_SUB', useValue: { publish: async () => {} } }],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new HttpExceptionLogFilter());
    app.setBaseViewsDir(envConfig.templates.path);
    app.setViewEngine(envConfig.templates.engine);
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    testHelper = new TestHelper(app);
    db = await openTestDb(envConfig);

    users.push(await createUser(), await createUser());
    // Noise, because a plain area is smaller as JPEG than any variant and would be delivered as stored
    original = await sharp({
      create: {
        background: '#808080',
        channels: 3,
        height: 600,
        noise: { mean: 128, sigma: 30, type: 'gaussian' },
        width: 1200,
      },
    })
      .jpeg()
      .toBuffer();
    fileId = await upload(original, FILENAME, 'image/jpeg', users[0].cookie);
  });

  afterAll(async () => {
    if (fileId) await db.deleteFile(fileId);
    for (const { id } of users) await db.deleteUsers({ id });
    await db?.close();
    await app?.close();
  });

  it.each(['id', 'filename'])('delivers the image as WebP in the requested width (by %s)', async (by) => {
    const response = await download(`${by === 'id' ? `id/${fileId}` : FILENAME}?w=320`, users[0].cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    const variant = Buffer.from(await response.arrayBuffer());
    expect(await sharp(variant).metadata()).toMatchObject({ format: 'webp', height: 160, width: 320 });
    expect(variant.length).toBeLessThan(original.length);
  });

  it('delivers the stored file without a width', async () => {
    const response = await download(`id/${fileId}`, users[0].cookie);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(Buffer.from(await response.arrayBuffer()).equals(original)).toBe(true);
  });

  it('refuses a width outside the list, so nobody can have any number of versions computed', async () => {
    expect((await download(`id/${fileId}?w=321`, users[0].cookie)).status).toBe(400);
  });

  it('refuses a variant to whoever may not read the file, also when it is already computed', async () => {
    const file = await download(`id/${fileId}`, users[1].cookie);
    const variant = await download(`id/${fileId}?w=320`, users[1].cookie);
    expect(file.status).toBe(404);
    expect(variant.status).toBe(404);
    expect((await download(`id/${fileId}?w=320`)).status).toBe((await download(`id/${fileId}`)).status);
    expect((await download(`id/${fileId}?w=320`)).ok).toBe(false);
  });
});
