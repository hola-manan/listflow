/**
 * Where the enterprise SDK keeps its state: the refresh token encrypted with the
 * OS keychain (Electron safeStorage), the rest (cached policy, unsent events) as
 * JSON. Without a keychain the token isn't saved, so sign-in lasts until quit.
 */
import { safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { StateStorage, StoredState } from '../enterprise/index.js';

interface StateOnDisk extends Omit<StoredState, 'refreshToken'> { refreshTokenEnc?: string }

export class KeychainStateStorage implements StateStorage {
  constructor(private file: string) {}

  /** A file or token that can't be read is dropped: the user signs in again rather than being locked out. */
  async load(): Promise<StoredState> {
    let disk: unknown;
    try { disk = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return {}; }
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return {};
    const { refreshTokenEnc, ...rest } = disk as StateOnDisk;
    return { ...rest, ...(refreshTokenEnc ? { refreshToken: decrypt(refreshTokenEnc) } : {}) };
  }

  async save(state: StoredState) {
    const { refreshToken, ...rest } = state;
    const disk: StateOnDisk = {
      ...rest,
      ...(refreshToken && isKeychainUsable() ? { refreshTokenEnc: safeStorage.encryptString(refreshToken).toString('base64') } : {}),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(disk), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** On Linux without a keyring, Electron "encrypts" with a fixed key: that isn't protection. */
function isKeychainUsable() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
}

function decrypt(base64: string): string | undefined {
  if (!isKeychainUsable()) return undefined;
  try { return safeStorage.decryptString(Buffer.from(base64, 'base64')); } catch { return undefined; }
}
