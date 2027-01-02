import { Router, Request, Response } from 'express';
import { requireRole } from '../middleware/rbac.js';
import { AppError } from '../middleware/error-handler.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import {
  normalizeBaseUrl,
  prepareApiKeyDownloadRequest,
  ping,
  navidromeErrorText,
  type NavidromeConfig,
} from '../voice/audio/navidrome.js';
import { validateMusicFolder, isFolderReadable } from '../voice/audio/navidrome-local.js';

export const navidromeRoutes: Router = Router();

navidromeRoutes.use(requireRole('admin'));

type AuthMode = 'password' | 'apiKey';

function readMode(value: unknown): AuthMode | null {
  if (value === undefined || value === null || value === 'password') {
    return 'password';
  }

  return value === 'apiKey' ? 'apiKey' : null;
}

async function getOrCreateSettings(prisma: any) {
  const existing = await prisma.navidromeSettings.findFirst();
  if (existing) return existing;
  return prisma.navidromeSettings.create({ data: {} });
}

function configFromSettings(s: any): NavidromeConfig | null {
  if (!s?.url) return null;

  const mode = readMode(s.authMode);

  if (mode === 'apiKey') {
    if (
      typeof s.apiKey !== 'string' ||
      !s.apiKey.startsWith('enc:')
    ) {
      return null;
    }

    try {
      const cfg: NavidromeConfig = {
        authMode: 'apiKey',
        url: s.url,
        apiKey: decrypt(s.apiKey),
        musicFolder: s.musicFolder || null,
      };

      prepareApiKeyDownloadRequest(cfg, 'validation');
      return cfg;
    } catch {
      throw new Error('Invalid stored Navidrome API-key configuration');
    }
  }

  if (mode !== 'password' || !s.username || !s.password) {
    return null;
  }

  return {
    authMode: 'password',
    url: s.url,
    username: s.username,
    password: decrypt(s.password),
    musicFolder: s.musicFolder || null,
  };
}

export async function loadNavidromeConfig(
  prisma: any
): Promise<NavidromeConfig | null> {
  const s = await prisma.navidromeSettings.findFirst();
  if (!s?.enabled) return null;
  return configFromSettings(s);
}

navidromeRoutes.get('/settings', async (req: Request, res: Response, next) => {
  try {
    const s = await getOrCreateSettings(req.app.locals.prisma);
    const authMode = readMode(s.authMode);

    if (!authMode) {
      throw new AppError(400, 'Invalid stored authentication mode');
    }

    res.set('Cache-Control', 'no-store');

    res.json({
      enabled: s.enabled,
      url: s.url,
      authMode,
      username: authMode === 'password' ? s.username : null,
      hasPassword: authMode === 'password' && !!s.password,
      hasApiKey: authMode === 'apiKey' && !!s.apiKey,
      musicFolder: s.musicFolder ?? null,
    });
  } catch (err) { next(err); }
});

navidromeRoutes.put('/settings', async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const current = await getOrCreateSettings(prisma);

    const {
      enabled,
      url,
      username,
      password,
      apiKey,
      authMode,
      musicFolder,
    } = req.body;

    if (
      authMode !== undefined &&
      authMode !== 'password' &&
      authMode !== 'apiKey'
    ) {
      throw new AppError(400, 'Invalid Navidrome authentication mode');
    }

    const previousMode = readMode(current.authMode);
    const mode = authMode ?? previousMode;

    if (!mode) {
      throw new AppError(400, 'Invalid Navidrome authentication mode');
    }

    if (
      (password !== undefined && typeof password !== 'string') ||
      (apiKey !== undefined && typeof apiKey !== 'string') ||
      (username !== undefined && username !== null && typeof username !== 'string')
    ) {
      throw new AppError(400, 'Invalid Navidrome credentials');
    }

    const data: any = { authMode: mode };

    if (enabled !== undefined) data.enabled = !!enabled;

    if (url !== undefined) {
      if (typeof url !== 'string' && url !== null) {
        throw new AppError(400, 'Invalid Navidrome URL');
      }

      if (url) {
        try {
          data.url = normalizeBaseUrl(url);
        } catch (err: any) {
          throw new AppError(400, err.message);
        }
      } else {
        data.url = null;
      }
    }

    if (musicFolder !== undefined) {
      try {
        data.musicFolder = validateMusicFolder(musicFolder);
      } catch (err: any) {
        throw new AppError(400, err.message);
      }
    }

    const nextUrl = data.url !== undefined ? data.url : current.url;

    if (mode === 'apiKey') {
      if (username || password) {
        throw new AppError(400, 'Do not mix password and API-key credentials');
      }

      if (!nextUrl || new URL(normalizeBaseUrl(nextUrl)).protocol !== 'https:') {
        throw new AppError(400, 'Navidrome API-key authentication requires HTTPS');
      }

      const changedUrl = nextUrl !== current.url;
      const changedMode = previousMode !== 'apiKey';

      if (
        !apiKey &&
        (
          changedUrl ||
          changedMode ||
          typeof current.apiKey !== 'string' ||
          !current.apiKey.startsWith('enc:')
        )
      ) {
        throw new AppError(400, 'Enter a new Navidrome API key');
      }

      try {
        const secret = apiKey || decrypt(current.apiKey);

        prepareApiKeyDownloadRequest({
          authMode: 'apiKey',
          url: nextUrl,
          apiKey: secret,
        }, 'validation');

        if (apiKey) data.apiKey = encrypt(apiKey);
      } catch {
        throw new AppError(400, 'Invalid Navidrome API key or configuration');
      }

      data.username = null;
      data.password = null;
    } else {
      if (apiKey) {
        throw new AppError(400, 'Do not mix password and API-key credentials');
      }

      if (
        previousMode !== 'password' &&
        (!username || !password || !nextUrl)
      ) {
        throw new AppError(400, 'Enter URL, user name and password');
      }

      if (username !== undefined) data.username = username || null;

      // Empty password keeps the existing password in password mode.
      if (password) data.password = encrypt(password);

      data.apiKey = null;
    }

    await prisma.navidromeSettings.update({
      where: { id: current.id },
      data,
    });

    res.json({ success: true });
  } catch (err) { next(err); }
});

navidromeRoutes.post('/test', async (req: Request, res: Response, next) => {
  try {
    const s = await req.app.locals.prisma.navidromeSettings.findFirst();
    const cfg = configFromSettings(s);

    if (!cfg) {
      throw new AppError(400, 'Save Navidrome URL and credentials first');
    }

    const folderReadable = s.musicFolder
      ? await isFolderReadable(s.musicFolder)
      : null;

    try {
      const info = await ping(cfg);
      res.json({ ok: true, ...info, folderReadable });
    } catch (err: any) {
      throw new AppError(502, navidromeErrorText(err.message));
    }
  } catch (err) { next(err); }
});
