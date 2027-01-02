import type { Firestore } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import type { ExactPhotoObjectStore } from "./photo-object-store";
import {
  reconcileUnknownPhotoGenerationAndCleanup,
  type PhotoAbsenceProofOptions,
  type PhotoCleanupResult,
} from "./photo-cleanup";
import { runPhotoAssetScanBatch } from "./photo-scanner";

const cursorPath = "kcalcuePhotoCleanup/current";
const STALE_DELETING_MS = 24 * 60 * 60 * 1000;

export interface PhotoCleanupBatchResult {
  scanned: number;
  wrapped: boolean;
  cursor: string | null;
  staleOver24hCount: number;
  stoppedEarly?: boolean;
  outcomes: Array<{
    path: string;
    result: PhotoCleanupResult | "invalid_path" | "error";
    code?: string;
  }>;
}

export interface PhotoCleanupBatchOptions extends PhotoAbsenceProofOptions {
  beforeItem?: () => Promise<boolean>;
}

// This scans deleting assets only; a separate expiry pass must transition
// abandoned uploading/staged assets before an operator can run this batch.
// The cursor is checkpointed before object calls. A crash can delay a page,
// but the next end-of-index wrap revisits it; poisoned entries cannot starve
// later assets.
export async function runDeletingPhotoCleanupBatch(
  db: Firestore,
  objects: Pick<
    ExactPhotoObjectStore,
    "metadata" | "read" | "deleteGeneration"
  > &
    Partial<
      Pick<ExactPhotoObjectStore, "verifyGenerationAbsent" | "verifyKeyAbsent">
    >,
  maxItems = 5,
  options?: PhotoCleanupBatchOptions
): Promise<PhotoCleanupBatchResult> {
  const nowMs = options?.nowMs ?? Date.now();
  let staleOver24hCount = 0;
  const batch = await runPhotoAssetScanBatch<PhotoCleanupResult>({
    db,
    cursorPath,
    query: db
      .collectionGroup("photoAssets")
      .where("state", "==", "deleting")
      .orderBy(FieldPath.documentId()),
    maxItems,
    invalidBatchCode: "invalid_photo_cleanup_batch",
    cursorCorruptCode: "photo_cleanup_cursor_corrupt",
    cursorConflictCode: "photo_cleanup_cursor_conflict",
    beforeItem: options?.beforeItem,
    onDoc: (doc) => {
      const updatedAt = doc.data()?.updatedAt;
      if (
        updatedAt instanceof Timestamp &&
        nowMs - updatedAt.toMillis() > STALE_DELETING_MS
      ) {
        staleOver24hCount += 1;
      }
    },
    processItem: (uid, uploadId) =>
      reconcileUnknownPhotoGenerationAndCleanup(
        db,
        objects,
        uid,
        uploadId,
        options
      ),
  });
  return {
    ...batch,
    staleOver24hCount,
  };
}
