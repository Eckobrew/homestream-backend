import crypto from 'node:crypto';
import { readDevices, writeDevices, stateDatabase, stateTransaction, deviceHash } from '@/state/database';
export interface PairedDevice {
  deviceId: string; deviceName: string; client: string; pairedAt: string; lastSeen: string;
  pairedLocally: boolean; activeProfileId?: string;
}
const valid = (token: string) => /^hst_dev_[a-f0-9]{48}$/.test(token);
export const loadDevices = () => readDevices<PairedDevice>();
export const saveDevices = (devices: Record<string, PairedDevice>) => writeDevices(devices);
function upsertDeviceRow(key: string, device: PairedDevice) {
  stateDatabase()
    .prepare('INSERT INTO devices(credential_hash,value) VALUES (?,?) ON CONFLICT(credential_hash) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(device));
}
function readDeviceRow(key: string): PairedDevice | undefined {
  const row = stateDatabase().prepare('SELECT value FROM devices WHERE credential_hash=?').get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as PairedDevice : undefined;
}
export function registerDevice(deviceId: string, deviceName: string, client = 'android', pairedLocally = true, _forceNew = false): PairedDevice & { token: string } {
  // Raw credentials are returned once. Re-pairing issues a fresh credential.
  const token = `hst_dev_${crypto.randomBytes(24).toString('hex')}`;
  const now = new Date().toISOString();
  const device: PairedDevice = { deviceId: deviceId.trim() || crypto.randomUUID(), deviceName: deviceName || 'HomeStream Mobile Device', client, pairedAt: now, lastSeen: now, pairedLocally };
  upsertDeviceRow(deviceHash(token), device);
  return { ...device, token };
}
export function registeredDevice(token: string): PairedDevice | undefined {
  if (!valid(token)) return;
  return readDeviceRow(deviceHash(token));
}
export function isValidDeviceToken(token: string): boolean {
  const key = deviceHash(token);
  const device = valid(token) ? readDeviceRow(key) : undefined;
  if (!device) return false;
  if (Date.now() - Date.parse(device.lastSeen) > 60000) {
    const db = stateDatabase();
    stateTransaction(db, () => {
      const current = readDeviceRow(key);
      if (current) upsertDeviceRow(key, { ...current, lastSeen: new Date().toISOString() });
    });
  }
  return true;
}
export const isLocallyPairedDeviceToken = (token: string) => registeredDevice(token)?.pairedLocally === true;
export function selectedTokenProfile(token: string): string | undefined {
  if (!token) return undefined;
  return readDeviceRow(deviceHash(token))?.activeProfileId;
}
export function selectDeviceProfile(token: string, profileId: string) {
  if (!token) throw new Error('Device not registered');
  const key = deviceHash(token);
  const db = stateDatabase();
  stateTransaction(db, () => {
    const existing = readDeviceRow(key);
    const now = new Date().toISOString();
    upsertDeviceRow(
      key,
      existing
        ? { ...existing, activeProfileId: profileId, lastSeen: now }
        : {
            deviceId: 'session-device',
            deviceName: 'HomeStream Client',
            client: 'android',
            pairedAt: now,
            lastSeen: now,
            pairedLocally: true,
            activeProfileId: profileId,
          }
    );
  });
}
