/**
 * livekit-phone-inbound/bridge/clients.ts: listing and deleting rooms, which the phone runtime's room
 * client does not do. The SDK is imported on first use, or before the first call by `warm`.
 */
import type { ListedRoom } from './room.js';

export interface LiveKitCredentials { readonly url: string; readonly apiKey: string; readonly apiSecret: string }

/** The SDK gives seconds, as a bigint or a string; older ones have no milliseconds. */
const seconds = (v: unknown): number => Number(v ?? Number.NaN);

export function createRoomAdmin(credentials: LiveKitCredentials): {
  listRooms(): Promise<readonly ListedRoom[]>; deleteRoom(name: string): Promise<void>; warm(): Promise<void> } {
  let client: Promise<{
    listRooms(): Promise<Array<{ name?: string; creationTime?: unknown; numParticipants?: number }>>;
    deleteRoom(name: string): Promise<void>;
  }> | undefined;
  const get = () => {
    client ??= import('livekit-server-sdk').then(({ RoomServiceClient }) =>
      new RoomServiceClient(credentials.url, credentials.apiKey, credentials.apiSecret) as never);
    client.catch(() => { client = undefined; });
    return client!;
  };
  return {
    async listRooms() {
      const rooms = await (await get()).listRooms();
      return rooms.map((r) => ({
        name: r.name ?? '', createdAtMs: seconds(r.creationTime) * 1_000, participants: r.numParticipants ?? 0,
      }));
    },
    async deleteRoom(name) {
      await (await get()).deleteRoom(name);
    },
    async warm() {
      await get();
    },
  };
}
