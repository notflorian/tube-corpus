import type { JobRunner, RunnerOptions } from '../jobs/runner';

export const inputTimeoutMs = 10_000;

export type BatchProvider = 'local_import' | 'synthetic';
export type DashboardState = Awaited<ReturnType<JobRunner['dashboard']>> & {
  provider: BatchProvider;
  configured: boolean;
};
export type DashboardCommand =
  | { action: 'dashboard'; jobId?: string }
  | { action: 'launch'; jobId: string; input: string; individual: boolean; options: RunnerOptions }
  | { action: 'pause' | 'cancel' | 'resume'; jobId: string }
  | { action: 'retry'; jobId: string; videoId: string; newJobId?: string };
