import { ValidationError } from '../domain/validation';

export type StorageErrorCode =
  | 'invalid_input'
  | 'identity_mismatch'
  | 'not_found'
  | 'conflict'
  | 'illegal_transition'
  | 'job_not_running'
  | 'stale_discovery'
  | 'not_eligible'
  | 'lease_conflict'
  | 'lease_expired'
  | 'stale_claim'
  | 'quota_exceeded'
  | 'version_conflict'
  | 'closed'
  | 'unsupported_environment'
  | 'transaction_failed';

/**
 * The only error type the store raises. Messages are fixed or name fields only; they never
 * include record content, URLs or the text of an underlying browser error.
 */
export class StorageError extends Error {
  override readonly name = 'StorageError';

  constructor(readonly code: StorageErrorCode, message: string) {
    super(message);
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : '';
}

export function toStorageError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  if (error instanceof ValidationError) return new StorageError('invalid_input', `Invalid input: ${error.message}.`);

  switch (errorName(error)) {
    case 'QuotaExceededError':
      return new StorageError('quota_exceeded', 'The browser storage quota is exhausted. Free disk space or remove local data, then retry. No partial change was saved.');
    case 'DataError':
      return new StorageError('invalid_input', 'Invalid input: a record key is malformed.');
    case 'ConstraintError':
      return new StorageError('conflict', 'A record with the same key already exists. No partial change was saved.');
    case 'VersionError':
      return new StorageError('version_conflict', 'The local database was created by a newer extension version. Update the extension before opening it.');
    case 'InvalidStateError':
      return new StorageError('closed', 'The local database connection is closed. Reopen the store and retry.');
    default:
      return new StorageError('transaction_failed', 'The local database transaction failed and was rolled back. Retry the operation.');
  }
}
