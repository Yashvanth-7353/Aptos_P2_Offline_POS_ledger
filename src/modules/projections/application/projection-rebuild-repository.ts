/**
 * Projection rebuild port (T027; `STACK.md` §5.5).
 *
 * A rebuild writes a new generation, hashes it canonically and publishes it only when it matches
 * the active generation. Readers keep reading the active generation until the pointer switches, so
 * a partial or mismatched rebuild is never visible.
 */

export type ProjectionGenerationStatus =
  'BUILDING' | 'CATCHING_UP' | 'READY' | 'ACTIVE' | 'RETIRED' | 'FAILED';

export interface ProjectionRebuildResult {
  readonly generationId: string;
  readonly status: ProjectionGenerationStatus;
  readonly rowCount: number;
  /** SHA-256 of the canonical rows, lowercase hex. */
  readonly contentSha256: string;
  /** The hash the active generation carried before this rebuild, or `null` for the first one. */
  readonly previousContentSha256: string | null;
  /** Last committed posting sequence per store, captured at the rebuild's snapshot. */
  readonly sourceWatermarks: Readonly<Record<string, string>>;
  readonly publishedAt: string;
}

export interface ProjectionBuildStatus {
  readonly activeGenerationId: string | null;
  readonly latestGenerationId: string | null;
  readonly status: ProjectionGenerationStatus | null;
  readonly rowCount: number;
  readonly contentSha256: string | null;
  readonly sourceWatermarks: Readonly<Record<string, string>>;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface ProjectionRebuildRepository {
  rebuildStoreDayTotals(): Promise<ProjectionRebuildResult>;
  getBuildStatus(): Promise<ProjectionBuildStatus>;
}
