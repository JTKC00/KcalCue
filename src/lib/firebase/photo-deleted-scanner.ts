import type { Firestore } from "firebase-admin/firestore";
import { FieldPath } from "firebase-admin/firestore";
import type {
  ExactPhotoObjectStore,
  PhotoBucketIdentity,
} from "./photo-object-store";
import {
  reconcileDeletedPhotoAsset,
  type DeletedPhotoReconcileResult,
} from "./photo-cleanup";
import { runPhotoAssetScanBatch } from "./photo-scanner";

const cursorPath = "kcalcuePhotoDeletedReconcile/current";

export interface DeletedPhotoReconcileBatchResult {
  scanned: number;
  wrapped: boolean;
  cursor: string | null;
  stoppedEarly?: boolean;
  outcomes: Array<{
    path: string;
    result: DeletedPhotoReconcileResult | "invalid_path" | "error";
    code?: string;
  }>;
}

export interface DeletedPhotoReconcileBatchOptions {
  absenceProof?: PhotoBucketIdentity;
  beforeItem?: () => Promise<boolean>;
}

// Deleted tombstones stay in the index, so the cursor wraps and can find a
// write that arrives after an earlier scan. Metadata 404/denied never proves
// permanent absence.
export async function runDeletedPhotoReconcileBatch(
  db: Firestore,
  objects: Pick<
    ExactPhotoObjectStore,
    "metadata" | "read" | "deleteGeneration"
  > &
    Partial<
      Pick<ExactPhotoObjectStore, "verifyGenerationAbsent" | "verifyKeyAbsent">
    >,
  maxItems = 5,
  options?: DeletedPhotoReconcileBatchOptions
): Promise<DeletedPhotoReconcileBatchResult> {
  return runPhotoAssetScanBatch<DeletedPhotoReconcileResult>({
    db,
    cursorPath,
    query: db
      .collectionGroup("photoAssets")
      .where("state", "==", "deleted")
      .orderBy(FieldPath.documentId()),
    maxItems,
    invalidBatchCode: "invalid_photo_reconcile_batch",
    cursorCorruptCode: "photo_reconcile_cursor_corrupt",
    cursorConflictCode: "photo_reconcile_cursor_conflict",
    beforeItem: options?.beforeItem,
    processItem: (uid, uploadId) =>
      reconcileDeletedPhotoAsset(db, objects, uid, uploadId, options),
  });
}
