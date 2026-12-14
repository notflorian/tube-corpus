import { toStorageError } from './errors';

export const databaseName = 'tube-corpus';

/** Increase this and add a step to `upgrade` for every schema change; never edit a released step. */
export const schemaVersion = 2;

export type StoreName = 'channels' | 'videos' | 'tracks' | 'jobs' | 'jobItems' | 'scheduler';

function upgrade(db: IDBDatabase, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore('channels', { keyPath: 'channelId' });

    db.createObjectStore('videos', { keyPath: 'videoId' })
      .createIndex('byChannelId', 'channel.channelId');

    db.createObjectStore('tracks', { keyPath: ['videoId', 'trackKey'] })
      .createIndex('byVideoId', 'videoId');

    const jobs = db.createObjectStore('jobs', { keyPath: 'jobId' });
    jobs.createIndex('byChannelId', 'channelId');
    jobs.createIndex('byStatus', 'status');

    const jobItems = db.createObjectStore('jobItems', { keyPath: ['jobId', 'videoId'] });
    jobItems.createIndex('byJobId', 'jobId');
    jobItems.createIndex('byJobIdAndStatus', ['jobId', 'status']);
    jobItems.createIndex('byVideoId', 'videoId');
  }
  if (oldVersion < 2) db.createObjectStore('scheduler');
}

/**
 * Opens the database at the current schema version, running pending upgrade steps in the
 * version-change transaction. Every connection closes itself when another context requests
 * a newer version, so an upgrade in one extension page is never blocked by another.
 */
export function openDatabase(factory: IDBFactory, name = databaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(name, schemaVersion);
    } catch (error) {
      reject(toStorageError(error));
      return;
    }
    request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(toStorageError(request.error));
  });
}
