export const publisherFormat = 3;

export type LibrarySource = {
  revision: number;
  cursor: number;
  completedRecords: number;
  jobHash: string;
};

export function librarySource(input: unknown): LibrarySource | undefined {
  if (!input || typeof input !== 'object') return;
  const { revision, cursor, completedRecords, jobHash } = input as LibrarySource;
  if (!Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isSafeInteger(cursor) || cursor < 0 ||
      !Number.isSafeInteger(completedRecords) || completedRecords < 0 ||
      typeof jobHash !== 'string' || !/^[a-f0-9]{64}$/.test(jobHash)) return;
  return { revision, cursor, completedRecords, jobHash };
}

export function sameLibrarySource(a: unknown, b: unknown): boolean {
  const left = librarySource(a), right = librarySource(b);
  return Boolean(left && right && left.revision === right.revision && left.cursor === right.cursor &&
    left.completedRecords === right.completedRecords && left.jobHash === right.jobHash);
}
