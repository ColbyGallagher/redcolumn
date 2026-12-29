// For tests only. Not encryption: safeStorage belongs to Electron.
import type { SecretCipher } from '../src/host/config';

export const testCipher: SecretCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 0x5a)),
  decryptString: (data) => Buffer.from(data.map((byte) => byte ^ 0x5a)).toString(),
};
