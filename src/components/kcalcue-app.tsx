"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import Link from "next/link";
import { copy, errorCopy } from "@/content/zh-HK";
import {
  foodAnalysisSchema,
  normalizePortionNumber,
  type FoodAnalysis,
  type PortionUnit,
} from "@/lib/domain/food-analysis";
import {
  applyPortionPreset,
  assignEntrySource,
  convertPortionUnitWithMemory,
  createEditableFoodItems,
  effectivePortion,
  hasKnownPortion,
  isValidPortionAnchor,
  markUserClearedPortionMemory,
  normalizeEditableFoodPortions,
  pruneConvertibleUnitMemory,
  reconcilePortionAnchorWithProfile,
  reconcileUnitMemoryWithProfile,
  renameFoodItem,
  resolveTrustedUnitProfile,
  type EditableFoodItem,
  type ItemUnitPortionMemory,
  type PortionPreset,
  type UnitPortionMemory,
} from "@/lib/domain/editable-meal";
import { preparePhotoMilkAnalysis } from "@/lib/domain/photo-milk-analysis";
import {
  contradictoryDairyMilkLabel,
  mealPlantMilkContext,
  milkNeedsTypeConfirmation,
  normalizeFoodName,
  type MealPlantMilkContext,
} from "@/lib/nutrition/canonical";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  PHOTO_GENERIC_MILK_CONFIRMATION_REASON,
  PHOTO_MILK_OTHER_REASON,
  PLANT_MILK_CONTRADICTION_REASON,
} from "@/lib/nutrition/negative-rules";
import {
  PHOTO_MILK_CHOICES,
  photoMilkChoiceByLabel,
  type PhotoMilkChoiceId,
} from "@/lib/nutrition/photo-milk";
import { isStaleUnresolvedLowFatMilkMatch } from "@/lib/nutrition/resolver";
import {
  canReuseNutritionMatchForNameEdit,
  enrichmentContextKey,
  enrichUnresolvedMatches,
  isTransientLookupFailure,
  needsServerCatalogCheck,
  resolveNutritionMatchWithFallback,
  serverLookupRequestKey,
} from "@/lib/nutrition/client";
import { CATALOG_PROFILE_ID_PREFIX } from "@/lib/nutrition/catalog-entry";
import type { NutritionMatch } from "@/lib/nutrition/types";
import {
  DEMO_ANALYZE_DELAY_MS,
  analyzeAbortOutcome,
  loadingStepClass,
} from "@/lib/client/analyze-session";
import { DemoFoodVisionProvider } from "@/lib/providers/food-vision/demo";
import { OPENAI_HTTP_TIMEOUT_MS } from "@/lib/providers/food-vision/timeout";
import {
  inferSupportedImageMimeType,
  isHeicFile,
  type FoodVisionProvider,
} from "@/lib/providers/food-vision/types";
import { ImageInput } from "./image-input";
import { ImagePreviewFallback } from "./image-preview-fallback";
import {
  AlertIcon,
  CameraIcon,
  CheckIcon,
  ImageIcon,
  ShieldIcon,
  SparklesIcon,
} from "./icons";
import { ResultView } from "./result-view";
import type { PortionPreviewUpdate } from "./food-editor";
import { authorizedFetch } from "@/lib/firebase/client";
import type { MealDraft } from "@/lib/meals/types";
import {
  readAnalysisProvenance,
  type AnalysisProvenance,
  type AnalysisProvenanceMetadata,
} from "@/lib/domain/analysis-provenance";

type AppStage = "input" | "analyzing" | "result" | "unable" | "error";
type ProviderMode = FoodVisionProvider["mode"];
type AppMode = ProviderMode | "manual";

export interface EditorFlushResult {
  items: EditableFoodItem[];
  mode: AppMode;
  nutritionPending: boolean;
  invalidPortion: boolean;
}

interface PendingPortionEdit extends PortionPreviewUpdate {
  field: "portionMin" | "portionMax";
  peerAnchor?: number | null;
}

function computePortionRange(
  currentItem: EditableFoodItem,
  field: "portionMin" | "portionMax",
  value: number,
  peerAnchor?: number | null
): { portionMin: number; portionMax: number } {
  const baseMin =
    peerAnchor !== undefined ? peerAnchor : currentItem.portionMin;
  const baseMax =
    peerAnchor !== undefined ? peerAnchor : currentItem.portionMax;
  return {
    portionMin:
      field === "portionMin" ? value : Math.min(value, baseMin ?? value),
    portionMax:
      field === "portionMin" ? Math.max(value, baseMax ?? value) : value,
  };
}

function clearPortionAnchor(item: EditableFoodItem): EditableFoodItem {
  if (!("portionAnchor" in item)) return item;
  const next = { ...item };
  delete next.portionAnchor;
  return next;
}

interface AppError {
  code: string;
  title: string;
  body: string;
}

interface AnalyzeResponse {
  analysis?: unknown;
  analysisProvenance?: unknown;
  mode?: unknown;
  error?: { code?: unknown };
}

interface KcalCueAppProps {
  embedded?: boolean;
  initialProviderMode: ProviderMode;
  initialDraft?: MealDraft;
  enrichRestoredOnMount?: boolean;
  calorieCorrection?: MealDraft["calorieCorrection"];
  mealNote?: string | null;
  validationAttempt?: number;
  onDraftChange?: (
    change: Pick<
      MealDraft,
      "items" | "analysis" | "analysisProvenance" | "mode"
    > & {
      originalItems?: EditableFoodItem[];
      originalEnrichmentContext?: string | null;
      unitPortionMemory?: UnitPortionMemory;
      pendingNutritionItemIds?: string[];
    },
    file: File | null
  ) => void;
  onNutritionPendingChange?: (pending: boolean) => void;
  flushEditorRef?: RefObject<(() => EditorFlushResult) | null>;
  onExit?: () => void;
  onNewMeal?: () => void;
  manual?: boolean;
  onPhotoSelected?: (file: File | null) => void;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Give the server's 12-second partial-result deadline time to reach the client.
const NUTRITION_ENRICH_TIMEOUT_MS = 15_000;

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const timer = window.setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true }
    );
  });
}

function getError(code: string): AppError {
  const message = errorCopy[code] ?? errorCopy.unknown;
  return { code, ...message };
}

function createManualItem(): EditableFoodItem {
  const id = `manual-${crypto.randomUUID()}`;
  return {
    id,
    displayName: "",
    normalizedName: "",
    identityLevel: "ingredient",
    portionMin: 100,
    portionMax: 150,
    originalPortionMin: 100,
    originalPortionMax: 150,
    unit: "g",
    recognitionConfidence: 0.5,
    portionConfidence: 0.5,
    uncertaintyReasons: ["手動輸入仍需要你確認實際份量。"],
    nutritionMatch: null,
    entrySource: "manual",
  };
}

function normalizedNameForMatch(
  name: string,
  match: NutritionMatch | null
): string {
  if (!match?.profile) return name;
  return match.profile.source.provider === "usda-fdc" ||
    match.profile.id.startsWith(CATALOG_PROFILE_ID_PREFIX)
    ? name
    : match.profile.canonicalName;
}

function SiteHeader({ mode }: { mode: AppMode }) {
  const label =
    mode === "demo" ? "Demo Mode" : mode === "manual" ? "手動模式" : "AI Live";
  return (
    <header className="site-header">
      <div className="header-inner">
        <Link className="brand" href="/" aria-label="KcalCue 首頁">
          <span className="brand-mark" aria-hidden="true">
            <span />
          </span>
          <span>{copy.brand}</span>
        </Link>
        <div className="header-actions">
          <span
            className={`header-mode ${mode === "demo" ? "is-demo" : "is-live"}`}
          >
            <span />
            {label}
          </span>
          <a className="privacy-link" href="#privacy">
            <ShieldIcon />
            私隱
          </a>
        </div>
      </div>
    </header>
  );
}

function ModeBanner({ demoMode }: { demoMode: boolean }) {
  if (!demoMode) return null;
  return (
    <div className="mode-banner" role="status">
      <div className="mode-banner-icon">
        <SparklesIcon />
      </div>
      <div>
        <strong>{copy.demoTitle}</strong>
        <span>{copy.demoBody}</span>
      </div>
    </div>
  );
}

function HeroCopy({ embedded = false }: { embedded?: boolean }) {
  const Heading = embedded ? "h2" : "h1";
  return (
    <div className="hero-copy">
      <Heading>
        一張相，睇清一餐嘅<span>大概範圍。</span>
      </Heading>
      <p>{copy.heroBody}</p>
      <div className="principle-pill">
        <CheckIcon />
        {copy.rangePrinciple}
      </div>
      <ul className="trust-row" aria-label="產品特點">
        <li>卡路里範圍</li>
        <li>主要營養素</li>
        <li>可隨時修正</li>
      </ul>
    </div>
  );
}

function HowItWorks() {
  return (
    <section className="how-section" aria-labelledby="how-title">
      <div className="section-intro">
        <h2 id="how-title">由相片去到可修正嘅估算</h2>
        <p className="subhead">簡單三步</p>
      </div>
      <div className="step-grid">
        <article>
          <span className="step-number">01</span>
          <CameraIcon />
          <h3>影低餐點</h3>
          <p>由上而下影，盡量見到整個餐碟。</p>
        </article>
        <article>
          <span className="step-number">02</span>
          <SparklesIcon />
          <h3>辨認同估算</h3>
          <p>分開可見、估算同未知資料，唔會扮精準。</p>
        </article>
        <article>
          <span className="step-number">03</span>
          <CheckIcon />
          <h3>修正即時更新</h3>
          <p>改食物、份量或單位，無需再次呼叫 AI。</p>
        </article>
      </div>
    </section>
  );
}

function LoadingView({
  embedded = false,
  previewUrl,
  previewFailed,
  isHeic,
  demoMode,
  onCancel,
}: {
  embedded?: boolean;
  previewUrl: string | null;
  previewFailed: boolean;
  isHeic: boolean;
  demoMode: boolean;
  onCancel: () => void;
}) {
  const step = 0;
  const Container = embedded ? "div" : "main";
  const Heading = embedded ? "h2" : "h1";

  return (
    <Container
      className="state-page"
      id={embedded ? undefined : "main-content"}
      tabIndex={embedded ? undefined : -1}
    >
      <section className="loading-card" aria-live="polite" aria-busy="true">
        <div className="loading-visual">
          {previewFailed ? (
            <ImagePreviewFallback isHeic={isHeic} />
          ) : previewUrl ? (
            // A local object URL is the appropriate preview source here.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={previewUrl} alt="正在分析的餐點相片" />
          ) : (
            <ImageIcon />
          )}
          <div className="scan-line" aria-hidden="true" />
        </div>
        <div className="loading-content">
          <div className="loading-orbit" aria-hidden="true">
            <SparklesIcon />
          </div>
          <Heading>{copy.loadingTitle}</Heading>
          <p className="subhead">{demoMode ? "準備示範結果" : "AI 圖片分析"}</p>
          <p>{copy.loadingBody}</p>
          <p className={loadingStepClass(step, 0)}>
            等候 AI 圖片分析完成；營養資料會在結果頁繼續補查。
          </p>
          <div className="loading-actions">
            <button
              className="button button-secondary"
              type="button"
              onClick={onCancel}
            >
              {copy.cancelAnalyze}
            </button>
          </div>
        </div>
      </section>
    </Container>
  );
}

interface RecoveryViewProps {
  embedded?: boolean;
  kind: "unable" | "error";
  error: AppError | null;
  previewUrl: string | null;
  previewFailed: boolean;
  isHeic: boolean;
  onRetry: () => void;
  onReplace: () => void;
  onManual: () => void;
  onDemo: () => void;
  showDemoFallback: boolean;
}

function RecoveryView({
  embedded = false,
  kind,
  error,
  previewUrl,
  previewFailed,
  isHeic,
  onRetry,
  onReplace,
  onManual,
  onDemo,
  showDemoFallback,
}: RecoveryViewProps) {
  const title =
    kind === "unable"
      ? copy.unableTitle
      : (error?.title ?? errorCopy.unknown.title);
  const body =
    kind === "unable"
      ? copy.unableBody
      : (error?.body ?? errorCopy.unknown.body);
  const Container = embedded ? "div" : "main";
  const Heading = embedded ? "h2" : "h1";

  return (
    <Container
      className="state-page"
      id={embedded ? undefined : "main-content"}
      tabIndex={embedded ? undefined : -1}
    >
      <section
        className="recovery-card"
        role={kind === "error" ? "alert" : "status"}
      >
        {previewFailed ? (
          <ImagePreviewFallback isHeic={isHeic} />
        ) : previewUrl ? (
          <div className="recovery-photo">
            {/* A local object URL is the appropriate preview source here. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={previewUrl} alt="未能完成分析的餐點相片" />
          </div>
        ) : null}
        <div className="recovery-content">
          <div className="recovery-icon">
            <AlertIcon />
          </div>
          <Heading>{title}</Heading>
          <p className="subhead">
            {kind === "unable" ? "需要多少少資料" : "可以重新處理"}
          </p>
          <p>{body}</p>
          <div className="recovery-actions">
            <button
              className="button button-primary"
              type="button"
              onClick={onRetry}
            >
              {copy.retry}
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={onReplace}
            >
              {copy.replacePhoto}
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={onManual}
            >
              {copy.manualInput}
            </button>
            {showDemoFallback ? (
              <button
                className="button button-ghost"
                type="button"
                onClick={onDemo}
              >
                {copy.useDemo}
              </button>
            ) : null}
          </div>
        </div>
      </section>
    </Container>
  );
}

function SiteFooter() {
  return (
    <footer className="site-footer" id="privacy">
      <div>
        <Link className="brand footer-brand" href="/">
          <span className="brand-mark" aria-hidden="true">
            <span />
          </span>
          {copy.brand}
        </Link>
        <p>精準呈現不確定性，而唔係假裝精準。</p>
      </div>
      <div className="footer-note">
        <ShieldIcon />
        <p>{copy.privacyShort} 結果只供一般參考，並非醫療建議。</p>
      </div>
    </footer>
  );
}

function reapplyPlantMilkGuard(
  items: EditableFoodItem[],
  context: MealPlantMilkContext,
  provider: LocalNutritionProvider
): EditableFoodItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (!hasKnownPortion(item) || !item.displayName.trim()) return item;
    const guarded = contradictoryDairyMilkLabel(item, context);
    const wasGuarded =
      item.nutritionMatch?.reasons[0] === PLANT_MILK_CONTRADICTION_REASON;
    if (!guarded && !wasGuarded) return item;
    const match = provider.resolve(item, context);
    if (
      item.nutritionMatch?.includedInTotal === match.includedInTotal &&
      item.nutritionMatch?.profile?.id === match.profile?.id &&
      item.nutritionMatch?.reasons[0] === match.reasons[0]
    )
      return item;
    changed = true;
    return { ...item, nutritionMatch: match };
  });
  return changed ? next : items;
}

function reapplyPhotoMilkGuard(
  items: EditableFoodItem[],
  context: MealPlantMilkContext,
  provider: LocalNutritionProvider
): EditableFoodItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (!hasKnownPortion(item) || !item.displayName.trim()) return item;
    const needs = milkNeedsTypeConfirmation(item, context);
    const was =
      item.nutritionMatch?.reasons[0] ===
      PHOTO_GENERIC_MILK_CONFIRMATION_REASON;
    const staleLowFat = isStaleUnresolvedLowFatMilkMatch(
      item,
      item.nutritionMatch,
      context
    );
    if (!needs && !was && !staleLowFat) return item;
    const match = provider.resolve(item, context);
    if (
      item.nutritionMatch?.includedInTotal === match.includedInTotal &&
      item.nutritionMatch?.profile?.id === match.profile?.id &&
      item.nutritionMatch?.reasons[0] === match.reasons[0]
    )
      return item;
    changed = true;
    return { ...item, nutritionMatch: match };
  });
  return changed ? next : items;
}

export function KcalCueApp({
  embedded,
  initialProviderMode,
  initialDraft,
  enrichRestoredOnMount = false,
  calorieCorrection,
  mealNote,
  validationAttempt = 0,
  onDraftChange,
  onNutritionPendingChange,
  flushEditorRef,
  onExit,
  onNewMeal,
  manual,
  onPhotoSelected,
}: KcalCueAppProps) {
  const isEmbedded = embedded ?? Boolean(onExit);
  const [stage, setStage] = useState<AppStage>(
    initialDraft?.items.length || manual ? "result" : "input"
  );
  const [file, setFile] = useState<File | null>(() =>
    initialDraft?.photo && !initialDraft.items.length
      ? new File([initialDraft.photo], "餐點.jpg", { type: "image/jpeg" })
      : null
  );
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [analysis, setAnalysis] = useState<FoodAnalysis | null>(
    initialDraft?.analysis ?? null
  );
  const [analysisProvenance, setAnalysisProvenance] =
    useState<AnalysisProvenance | null>(() =>
      initialDraft?.analysis
        ? readAnalysisProvenance(
            initialDraft.analysisProvenance,
            initialDraft.mode
          )
        : null
    );
  const [analysisOriginalItems, setAnalysisOriginalItems] = useState<
    EditableFoodItem[] | undefined
  >(undefined);
  const [originalEnrichmentContext, setOriginalEnrichmentContext] = useState<
    string | null | undefined
  >(() => initialDraft?.originalEnrichmentContext);
  const [items, setItems] = useState<EditableFoodItem[]>(() =>
    assignEntrySource(
      initialDraft?.items.length
        ? initialDraft.items
        : manual
          ? [createManualItem()]
          : [],
      initialDraft?.analysis ?? null
    ).map(normalizeEditableFoodPortions)
  );
  const [unitPortionMemory, setUnitPortionMemory] = useState<UnitPortionMemory>(
    () => initialDraft?.unitPortionMemory ?? {}
  );
  const [activeMode, setActiveMode] = useState<AppMode>(
    initialDraft?.items.length
      ? initialDraft.mode
      : manual
        ? "manual"
        : initialProviderMode
  );
  const [appError, setAppError] = useState<AppError | null>(null);
  const [nutritionPending, setNutritionPending] = useState(false);
  const [pendingEditLookups, setPendingEditLookups] = useState(0);
  const [pendingNutritionItemIds, setPendingNutritionItemIds] = useState<
    string[]
  >(() => initialDraft?.pendingNutritionItemIds ?? []);
  const nutritionProvider = useMemo(() => new LocalNutritionProvider(), []);
  const originalFoods = useMemo(
    () =>
      new Map(
        createEditableFoodItems(analysis?.foods ?? []).map((food) => [
          food.id,
          food,
        ])
      ),
    [analysis]
  );
  const nameEditTimers = useRef(new Map<string, number>());
  const nameEditRevisions = useRef(new Map<string, number>());
  const itemLookupControllersRef = useRef(
    new Map<string, { controller: AbortController; timeoutId: number }>()
  );
  const itemLookupRequestKeysRef = useRef(new Map<string, string>());
  const activeLookupKeysRef = useRef(new Set<string>());
  const noteLookupTimerRef = useRef<number | null>(null);
  const noteLookupControllerRef = useRef<{
    controller: AbortController;
    timeoutId: number;
  } | null>(null);
  const noteLookupRevisionRef = useRef(0);
  const prevMealNoteRef = useRef<string | null>(mealNote?.trim() || null);
  const itemsRef = useRef<EditableFoodItem[]>(items);
  const unitPortionMemoryRef = useRef<UnitPortionMemory>(unitPortionMemory);
  const resolvedLookupCacheRef = useRef(new Map<string, NutritionMatch>());
  const portionPreviewsRef = useRef<Record<string, PendingPortionEdit>>({});
  const nutritionPendingRef = useRef(false);
  const analysisGenerationRef = useRef(0);
  const initialEnrichAbortRef = useRef<AbortController | null>(null);
  const initialEnrichTimeoutRef = useRef<number | null>(null);
  const initialEnrichTargetIdsRef = useRef(new Set<string>());
  const noteLookupTargetIdsRef = useRef(new Set<string>());
  const restoredEnrichTriggeredRef = useRef(false);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const editAbortRef = useRef(new AbortController());
  const plantMilkContext = useMemo(
    () => mealPlantMilkContext({ analysis, mealNote }),
    [analysis, mealNote]
  );
  const mealContextRef = useRef<MealPlantMilkContext>(plantMilkContext);
  const setCommittedItems = (
    updater:
      EditableFoodItem[] | ((current: EditableFoodItem[]) => EditableFoodItem[])
  ) => {
    const next =
      typeof updater === "function" ? updater(itemsRef.current) : updater;
    itemsRef.current = next;
    setItems(next);
  };
  const updateUnitPortionMemory = useCallback(
    (
      updater:
        UnitPortionMemory | ((current: UnitPortionMemory) => UnitPortionMemory)
    ) => {
      const next =
        typeof updater === "function"
          ? updater(unitPortionMemoryRef.current)
          : updater;
      unitPortionMemoryRef.current = next;
      setUnitPortionMemory(next);
    },
    []
  );
  const setItemUnitMemory = useCallback(
    (id: string, nextMemory: ItemUnitPortionMemory | undefined) => {
      updateUnitPortionMemory((current) => {
        if (nextMemory === undefined) {
          if (!(id in current)) return current;
          const next = { ...current };
          delete next[id];
          return next;
        }
        return { ...current, [id]: nextMemory };
      });
    },
    [updateUnitPortionMemory]
  );
  const clearLookupSessionCache = () => {
    resolvedLookupCacheRef.current.clear();
  };
  const recordCleanServerLookup = useCallback(
    (
      food: EditableFoodItem & { portionMin: number; portionMax: number },
      context: MealPlantMilkContext,
      match: NutritionMatch
    ) => {
      if (isTransientLookupFailure(match)) return;
      resolvedLookupCacheRef.current.set(
        serverLookupRequestKey(food, context),
        match
      );
    },
    []
  );
  const findCachedServerLookup = (
    food: EditableFoodItem & { portionMin: number; portionMax: number },
    localMatch: NutritionMatch,
    context: MealPlantMilkContext
  ): { skip: boolean; match: NutritionMatch } => {
    const exact = resolvedLookupCacheRef.current.get(
      serverLookupRequestKey(food, context)
    );
    if (exact && !isTransientLookupFailure(exact)) {
      return { skip: true, match: exact };
    }
    return { skip: false, match: localMatch };
  };
  const applyResolvedNutritionMatch = useCallback(
    (
      item: EditableFoodItem,
      resolvedMatch: NutritionMatch
    ): EditableFoodItem => {
      const reconciled = reconcilePortionAnchorWithProfile(
        {
          ...item,
          normalizedName: normalizedNameForMatch(
            item.normalizedName || item.displayName,
            resolvedMatch
          ),
          nutritionMatch: resolvedMatch,
        },
        resolvedMatch.profile,
        { reprojectOnProfileChange: true, preserveOnUnresolved: true }
      );
      if (reconciled.anchorDropped && hasKnownPortion(reconciled.item)) {
        const fallbackMatch = nutritionProvider.resolve(
          reconciled.item,
          mealContextRef.current
        );
        return {
          ...reconciled.item,
          normalizedName: normalizedNameForMatch(
            reconciled.item.normalizedName || reconciled.item.displayName,
            fallbackMatch
          ),
          nutritionMatch: fallbackMatch,
        };
      }
      return reconciled.item;
    },
    [nutritionProvider]
  );
  const syncPendingLookupState = useCallback(() => {
    const ids = new Set<string>();
    for (const key of activeLookupKeysRef.current) {
      if (key !== "__meal_note__") ids.add(key);
    }
    for (const id of initialEnrichTargetIdsRef.current) ids.add(id);
    for (const id of noteLookupTargetIdsRef.current) ids.add(id);
    const sorted = [...ids].sort();
    setPendingEditLookups(activeLookupKeysRef.current.size);
    setPendingNutritionItemIds((prev) =>
      prev.length === sorted.length &&
      prev.every((value, index) => value === sorted[index])
        ? prev
        : sorted
    );
  }, []);
  const setInitialNutritionPending = (pending: boolean) => {
    nutritionPendingRef.current = pending;
    setNutritionPending(pending);
  };
  const cancelInitialEnrichment = () => {
    analysisGenerationRef.current += 1;
    initialEnrichTargetIdsRef.current.clear();
    if (initialEnrichTimeoutRef.current !== null) {
      window.clearTimeout(initialEnrichTimeoutRef.current);
      initialEnrichTimeoutRef.current = null;
    }
    initialEnrichAbortRef.current?.abort("superseded");
    initialEnrichAbortRef.current = null;
    setInitialNutritionPending(false);
    syncPendingLookupState();
  };
  const cancelNoteLookup = () => {
    noteLookupRevisionRef.current += 1;
    noteLookupTargetIdsRef.current.clear();
    if (noteLookupTimerRef.current !== null) {
      window.clearTimeout(noteLookupTimerRef.current);
      noteLookupTimerRef.current = null;
    }
    if (noteLookupControllerRef.current) {
      window.clearTimeout(noteLookupControllerRef.current.timeoutId);
      noteLookupControllerRef.current.controller.abort("superseded");
      noteLookupControllerRef.current = null;
    }
    activeLookupKeysRef.current.delete("__meal_note__");
    syncPendingLookupState();
  };
  const prunePendingEnrichmentTarget = (id: string) => {
    const removedInitial = initialEnrichTargetIdsRef.current.delete(id);
    if (
      removedInitial &&
      nutritionPendingRef.current &&
      initialEnrichTargetIdsRef.current.size === 0
    ) {
      cancelInitialEnrichment();
    }
    const removedNote = noteLookupTargetIdsRef.current.delete(id);
    if (
      removedNote &&
      activeLookupKeysRef.current.has("__meal_note__") &&
      noteLookupTargetIdsRef.current.size === 0
    ) {
      cancelNoteLookup();
    }
    if (removedInitial || removedNote) {
      syncPendingLookupState();
    }
  };
  const clearItemLookupController = (id: string) => {
    const active = itemLookupControllersRef.current.get(id);
    if (!active) return;
    window.clearTimeout(active.timeoutId);
    active.controller.abort("superseded");
    itemLookupControllersRef.current.delete(id);
  };
  const clearAllEditLookups = () => {
    for (const timer of nameEditTimers.current.values()) {
      window.clearTimeout(timer);
    }
    nameEditTimers.current.clear();
    for (const active of itemLookupControllersRef.current.values()) {
      window.clearTimeout(active.timeoutId);
      active.controller.abort("superseded");
    }
    itemLookupControllersRef.current.clear();
    itemLookupRequestKeysRef.current.clear();
    if (noteLookupTimerRef.current !== null) {
      window.clearTimeout(noteLookupTimerRef.current);
      noteLookupTimerRef.current = null;
    }
    if (noteLookupControllerRef.current) {
      window.clearTimeout(noteLookupControllerRef.current.timeoutId);
      noteLookupControllerRef.current.controller.abort("superseded");
      noteLookupControllerRef.current = null;
    }
    noteLookupTargetIdsRef.current.clear();
    activeLookupKeysRef.current.clear();
    syncPendingLookupState();
  };
  const runInitialEnrichment = (
    seedItems: EditableFoodItem[],
    photoContext: MealPlantMilkContext,
    options?: { recheckContext?: boolean }
  ) => {
    cancelInitialEnrichment();
    const contextKey = enrichmentContextKey(photoContext);
    const initialNoteRevision = noteLookupRevisionRef.current;
    const recheckContext = Boolean(options?.recheckContext);
    const knownEntries = seedItems.flatMap((seed) => {
      if (!hasKnownPortion(seed)) return [];
      const seedMatchRef = seed.nutritionMatch ?? null;
      const localMatch =
        recheckContext || !seedMatchRef
          ? nutritionProvider.resolve(seed, photoContext)
          : seedMatchRef;
      if (
        !localMatch ||
        milkNeedsTypeConfirmation(seed, photoContext) ||
        seed.suspectedDuplicateMilk === true
      ) {
        return [];
      }
      return [{ id: seed.id, food: seed, seedMatchRef, localMatch }];
    });

    const targetIds = knownEntries
      .filter((entry) =>
        needsServerCatalogCheck(entry.food, entry.localMatch, photoContext)
      )
      .map((entry) => entry.id);

    if (targetIds.length === 0) {
      if (recheckContext) {
        const localById = new Map(
          knownEntries.map((entry) => [entry.id, entry])
        );
        setAnalysisOriginalItems((current) => {
          const base = current ?? seedItems;
          let changed = false;
          const next = base.map((item) => {
            const entry = localById.get(item.id);
            if (!entry || entry.localMatch === entry.seedMatchRef) return item;
            if ((item.nutritionMatch ?? null) !== entry.seedMatchRef)
              return item;
            changed = true;
            return { ...item, nutritionMatch: entry.localMatch };
          });
          return changed ? next : base;
        });
        setCommittedItems((current) =>
          current.map((item) => {
            const entry = localById.get(item.id);
            if (!entry || entry.localMatch === entry.seedMatchRef) return item;
            if ((item.nutritionMatch ?? null) !== entry.seedMatchRef)
              return item;
            if (
              item.displayName !== entry.food.displayName ||
              item.unit !== entry.food.unit
            )
              return item;
            return {
              ...item,
              normalizedName: normalizedNameForMatch(
                item.displayName,
                entry.localMatch
              ),
              nutritionMatch: entry.localMatch,
            };
          })
        );
      }
      setOriginalEnrichmentContext(contextKey);
      return;
    }

    const editSignal = editAbortRef.current.signal;
    if (editSignal.aborted) {
      setInitialNutritionPending(false);
      return;
    }

    const generation = analysisGenerationRef.current;
    const targetIdSet = new Set(targetIds);
    initialEnrichTargetIdsRef.current = new Set(targetIds);
    syncPendingLookupState();
    const nutritionController = new AbortController();
    initialEnrichAbortRef.current = nutritionController;
    const nutritionSignal = AbortSignal.any([
      editSignal,
      nutritionController.signal,
    ]);
    const entriesById = new Map(knownEntries.map((entry) => [entry.id, entry]));

    const canApplyToCurrentItem = (
      item: EditableFoodItem,
      seed: EditableFoodItem & { portionMin: number; portionMax: number },
      seedMatchRef: NutritionMatch | null,
      resolvedMatch?: NutritionMatch
    ) => {
      if (
        noteLookupRevisionRef.current !== initialNoteRevision ||
        enrichmentContextKey(mealContextRef.current) !== contextKey ||
        (targetIdSet.has(item.id) &&
          !initialEnrichTargetIdsRef.current.has(item.id)) ||
        noteLookupTargetIdsRef.current.has(item.id)
      ) {
        return false;
      }
      if (
        item.id !== seed.id ||
        item.displayName !== seed.displayName ||
        item.normalizedName !== seed.normalizedName ||
        !hasKnownPortion(item)
      ) {
        return false;
      }
      const matchUnchanged =
        (item.nutritionMatch ?? null) === seedMatchRef ||
        Boolean(
          seedMatchRef?.profile?.id.startsWith(
            `${CATALOG_PROFILE_ID_PREFIX}cfs-hk-frl-`
          ) && item.nutritionMatch?.profile?.id === seedMatchRef.profile.id
        );
      if (!matchUnchanged) {
        return false;
      }
      if (
        nameEditTimers.current.has(item.id) ||
        activeLookupKeysRef.current.has(item.id)
      ) {
        return false;
      }
      if (item.userMilkTypeChoice || item.suspectedDuplicateMilk === true)
        return false;
      if (contradictoryDairyMilkLabel(item, mealContextRef.current))
        return false;
      if (milkNeedsTypeConfirmation(item, mealContextRef.current)) return false;
      const currentEff = effectivePortion(item);
      const seedEff = effectivePortion(seed);
      if (
        seedEff?.unit === "piece" &&
        (!currentEff ||
          currentEff.unit !== "piece" ||
          currentEff.portionMax > 1 !== seedEff.portionMax > 1)
      ) {
        return false;
      }
      if (item.unit === seed.unit) return true;
      if (!resolvedMatch) return false;
      return Boolean(
        isValidPortionAnchor(item.portionAnchor) &&
        item.portionAnchor.unit === seed.unit &&
        (resolvedMatch.profile?.gramsPerUnit[seed.unit] ||
          resolvedMatch.profile?.nutrientsPerUnit?.[seed.unit])
      );
    };

    setInitialNutritionPending(true);
    const timeoutId = window.setTimeout(() => {
      if (initialEnrichTimeoutRef.current === timeoutId) {
        initialEnrichTimeoutRef.current = null;
      }
      nutritionController.abort("timeout");
      if (editSignal.aborted || analysisGenerationRef.current !== generation)
        return;
      setCommittedItems((current) =>
        current.map((item) => {
          const entry = entriesById.get(item.id);
          if (!entry || entry.localMatch.includedInTotal) return item;
          if (!canApplyToCurrentItem(item, entry.food, entry.seedMatchRef))
            return item;
          return {
            ...item,
            nutritionMatch: {
              ...entry.localMatch,
              reasons: [
                copy.nutritionLookupFailed,
                ...entry.localMatch.reasons.filter(
                  (reason) => reason !== copy.nutritionLookupFailed
                ),
              ],
            },
          };
        })
      );
      initialEnrichTargetIdsRef.current.clear();
      setInitialNutritionPending(false);
      syncPendingLookupState();
    }, NUTRITION_ENRICH_TIMEOUT_MS);
    initialEnrichTimeoutRef.current = timeoutId;

    let enrichSucceeded = false;
    void enrichUnresolvedMatches(
      knownEntries.map((entry) => entry.food),
      knownEntries.map((entry) => entry.localMatch),
      nutritionSignal,
      photoContext,
      {
        onStatus: (succeeded) => {
          enrichSucceeded = succeeded;
        },
        onResolvedItems: (resolved) => {
          for (const item of resolved) {
            if (!item.clean) continue;
            const entry = knownEntries[item.index];
            if (entry) {
              recordCleanServerLookup(entry.food, photoContext, item.match);
            }
          }
        },
      }
    )
      .then((matches) => {
        if (
          nutritionSignal.aborted ||
          analysisGenerationRef.current !== generation
        )
          return;
        const resolvedById = new Map(
          knownEntries.map((entry, idx) => [
            entry.id,
            {
              food: entry.food,
              seedMatchRef: entry.seedMatchRef,
              localMatch: entry.localMatch,
              resolvedMatch: matches[idx] ?? entry.localMatch,
            },
          ])
        );
        if (enrichSucceeded) {
          setOriginalEnrichmentContext(contextKey);
          setAnalysisOriginalItems((current) => {
            const base = current ?? seedItems;
            let changed = false;
            const next = base.map((item) => {
              const entry = resolvedById.get(item.id);
              if (!entry || entry.resolvedMatch === entry.seedMatchRef)
                return item;
              if ((item.nutritionMatch ?? null) !== entry.seedMatchRef)
                return item;
              changed = true;
              return { ...item, nutritionMatch: entry.resolvedMatch };
            });
            return changed ? next : base;
          });
        }
        const profileUpdates: Array<{
          id: string;
          unit: PortionUnit;
          hasPortion: boolean;
          profile: NutritionMatch["profile"];
        }> = [];
        setCommittedItems((current) =>
          current.map((item) => {
            const entry = resolvedById.get(item.id);
            if (!entry || entry.resolvedMatch === entry.seedMatchRef)
              return item;
            if (
              !canApplyToCurrentItem(
                item,
                entry.food,
                entry.seedMatchRef,
                entry.resolvedMatch
              )
            ) {
              return item;
            }
            const prevProfileId = item.nutritionMatch?.profile?.id ?? null;
            const reconciled = reconcilePortionAnchorWithProfile(
              {
                ...item,
                normalizedName: recheckContext
                  ? normalizedNameForMatch(
                      item.displayName,
                      entry.resolvedMatch
                    )
                  : item.normalizedName,
                nutritionMatch: entry.resolvedMatch,
              },
              entry.resolvedMatch.profile,
              { reprojectOnProfileChange: true, preserveOnUnresolved: true }
            );
            const nextItem =
              reconciled.anchorDropped && hasKnownPortion(reconciled.item)
                ? {
                    ...reconciled.item,
                    nutritionMatch: nutritionProvider.resolve(
                      reconciled.item,
                      mealContextRef.current
                    ),
                  }
                : reconciled.item;
            if (
              (nextItem.nutritionMatch?.profile?.id ?? null) !== prevProfileId
            ) {
              profileUpdates.push({
                id: nextItem.id,
                unit: nextItem.unit,
                hasPortion: hasKnownPortion(nextItem),
                profile: nextItem.nutritionMatch?.profile ?? null,
              });
            }
            return nextItem;
          })
        );
        for (const update of profileUpdates) {
          setItemUnitMemory(
            update.id,
            reconcileUnitMemoryWithProfile(
              unitPortionMemoryRef.current[update.id],
              update.unit,
              update.hasPortion,
              update.profile
            )
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (initialEnrichTimeoutRef.current === timeoutId) {
          initialEnrichTimeoutRef.current = null;
        }
        if (initialEnrichAbortRef.current === nutritionController) {
          initialEnrichAbortRef.current = null;
        }
        if (analysisGenerationRef.current === generation) {
          initialEnrichTargetIdsRef.current.clear();
          setInitialNutritionPending(false);
          syncPendingLookupState();
        }
      });
  };
  const clearPortionPreview = (id?: string) => {
    if (id === undefined) {
      if (Object.keys(portionPreviewsRef.current).length === 0) return;
      portionPreviewsRef.current = {};
      return;
    }
    if (!(id in portionPreviewsRef.current)) return;
    const next = { ...portionPreviewsRef.current };
    delete next[id];
    portionPreviewsRef.current = next;
  };
  const guardedItems = useMemo(
    () =>
      stage === "result"
        ? reapplyPhotoMilkGuard(
            reapplyPlantMilkGuard(items, plantMilkContext, nutritionProvider),
            plantMilkContext,
            nutritionProvider
          )
        : items,
    [stage, items, plantMilkContext, nutritionProvider]
  );
  const effectiveNutritionPending = nutritionPending || pendingEditLookups > 0;
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => {
    unitPortionMemoryRef.current = unitPortionMemory;
  }, [unitPortionMemory]);
  useLayoutEffect(() => {
    mealContextRef.current = plantMilkContext;
  }, [plantMilkContext]);
  useLayoutEffect(() => {
    onNutritionPendingChange?.(effectiveNutritionPending);
  }, [effectiveNutritionPending, onNutritionPendingChange]);
  useEffect(() => {
    return () => {
      onNutritionPendingChange?.(false);
    };
  }, [onNutritionPendingChange]);
  useLayoutEffect(() => {
    if (stage === "result") {
      onDraftChange?.(
        {
          items: guardedItems,
          analysis,
          analysisProvenance,
          mode: activeMode,
          ...(analysisOriginalItems
            ? { originalItems: analysisOriginalItems }
            : {}),
          ...(originalEnrichmentContext !== undefined
            ? { originalEnrichmentContext }
            : {}),
          unitPortionMemory:
            Object.keys(unitPortionMemory).length > 0
              ? unitPortionMemory
              : undefined,
          pendingNutritionItemIds:
            pendingNutritionItemIds.length > 0
              ? pendingNutritionItemIds
              : undefined,
        },
        file
      );
    }
  }, [
    stage,
    guardedItems,
    unitPortionMemory,
    pendingNutritionItemIds,
    analysisOriginalItems,
    originalEnrichmentContext,
    analysis,
    analysisProvenance,
    activeMode,
    file,
    onDraftChange,
  ]);
  useEffect(() => {
    if (!initialDraft?.photo) return;
    const url = URL.createObjectURL(initialDraft.photo);
    // Blob URLs must be created/revoked after hydration, never during server rendering.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [initialDraft?.photo]);

  const initialPendingIdsRef = useRef<readonly string[]>(
    initialDraft?.pendingNutritionItemIds ?? []
  );
  const runInitialEnrichmentRef = useRef(runInitialEnrichment);
  const resumePendingLookupRef = useRef<
    (
      id: string,
      food: EditableFoodItem & { portionMin: number; portionMax: number },
      localMatch: NutritionMatch
    ) => void
  >(() => {});
  useLayoutEffect(() => {
    runInitialEnrichmentRef.current = runInitialEnrichment;
  });

  useEffect(() => {
    if (editAbortRef.current.signal.aborted) {
      editAbortRef.current = new AbortController();
    }
    const timers = nameEditTimers.current;
    const itemControllers = itemLookupControllersRef.current;
    const activeKeys = activeLookupKeysRef.current;
    const itemRequestKeys = itemLookupRequestKeysRef.current;
    const initialTargets = initialEnrichTargetIdsRef.current;
    const noteTargets = noteLookupTargetIdsRef.current;
    return () => {
      analysisGenerationRef.current += 1;
      initialTargets.clear();
      noteTargets.clear();
      restoredEnrichTriggeredRef.current = false;
      nutritionPendingRef.current = false;
      setNutritionPending(false);
      if (initialEnrichTimeoutRef.current !== null) {
        window.clearTimeout(initialEnrichTimeoutRef.current);
        initialEnrichTimeoutRef.current = null;
      }
      initialEnrichAbortRef.current?.abort("unmount");
      initialEnrichAbortRef.current = null;
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      for (const active of itemControllers.values()) {
        window.clearTimeout(active.timeoutId);
        active.controller.abort("unmount");
      }
      itemControllers.clear();
      itemRequestKeys.clear();
      if (noteLookupTimerRef.current !== null) {
        window.clearTimeout(noteLookupTimerRef.current);
        noteLookupTimerRef.current = null;
      }
      if (noteLookupControllerRef.current) {
        window.clearTimeout(noteLookupControllerRef.current.timeoutId);
        noteLookupControllerRef.current.controller.abort("unmount");
        noteLookupControllerRef.current = null;
      }
      activeKeys.clear();
      setPendingEditLookups(0);
      analyzeAbortRef.current?.abort("unmount");
      editAbortRef.current.abort();
    };
  }, []);

  useEffect(() => {
    if (
      restoredEnrichTriggeredRef.current ||
      stage !== "result" ||
      initialProviderMode !== "live" ||
      activeMode === "demo" ||
      itemsRef.current.length === 0
    ) {
      return;
    }
    if (enrichRestoredOnMount) {
      restoredEnrichTriggeredRef.current = true;
      runInitialEnrichmentRef.current(
        itemsRef.current,
        mealContextRef.current,
        { recheckContext: true }
      );
      return;
    }
    const pendingIds = initialPendingIdsRef.current;
    if (pendingIds.length === 0) return;
    restoredEnrichTriggeredRef.current = true;
    const pendingSet = new Set(pendingIds);
    let resumed = 0;
    for (const item of itemsRef.current) {
      if (
        !pendingSet.has(item.id) ||
        !hasKnownPortion(item) ||
        !item.displayName.trim()
      ) {
        continue;
      }
      const localMatch = nutritionProvider.resolve(
        item,
        mealContextRef.current
      );
      if (!needsServerCatalogCheck(item, localMatch, mealContextRef.current)) {
        continue;
      }
      resumePendingLookupRef.current(item.id, item, localMatch);
      resumed += 1;
    }
    if (resumed === 0) {
      syncPendingLookupState();
    }
  }, [
    enrichRestoredOnMount,
    stage,
    initialProviderMode,
    activeMode,
    nutritionProvider,
    syncPendingLookupState,
  ]);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [stage]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    const nextNote = mealNote?.trim() || null;
    if (nextNote === prevMealNoteRef.current) return;
    prevMealNoteRef.current = nextNote;

    if (noteLookupTimerRef.current !== null) {
      window.clearTimeout(noteLookupTimerRef.current);
      noteLookupTimerRef.current = null;
    }
    if (noteLookupControllerRef.current) {
      window.clearTimeout(noteLookupControllerRef.current.timeoutId);
      noteLookupControllerRef.current.controller.abort("superseded");
      noteLookupControllerRef.current = null;
    }
    const revision = ++noteLookupRevisionRef.current;
    initialEnrichTargetIdsRef.current.clear();
    if (nutritionPendingRef.current) {
      setInitialNutritionPending(false);
    }
    if (
      stage !== "result" ||
      initialProviderMode !== "live" ||
      activeMode === "demo"
    ) {
      noteLookupTargetIdsRef.current.clear();
      activeLookupKeysRef.current.delete("__meal_note__");
      syncPendingLookupState();
      return;
    }

    const candidates = itemsRef.current.flatMap((item) => {
      if (!hasKnownPortion(item) || !item.displayName.trim()) return [];
      if (
        item.userMilkTypeChoice ||
        item.suspectedDuplicateMilk === true ||
        contradictoryDairyMilkLabel(item, plantMilkContext) ||
        milkNeedsTypeConfirmation(item, plantMilkContext)
      ) {
        return [];
      }
      const freshLocal = nutritionProvider.resolve(item, plantMilkContext);
      const hadCatalog = Boolean(
        item.nutritionMatch?.profile?.id.startsWith(CATALOG_PROFILE_ID_PREFIX)
      );
      if (
        !hadCatalog &&
        !needsServerCatalogCheck(item, freshLocal, plantMilkContext)
      )
        return [];
      return [
        {
          id: item.id,
          food: item,
          seedMatchRef: item.nutritionMatch ?? null,
          freshLocal,
        },
      ];
    });

    if (candidates.length === 0) {
      noteLookupTargetIdsRef.current.clear();
      activeLookupKeysRef.current.delete("__meal_note__");
      syncPendingLookupState();
      return;
    }

    for (const candidate of candidates) {
      const itemTimer = nameEditTimers.current.get(candidate.id);
      if (itemTimer !== undefined) {
        window.clearTimeout(itemTimer);
        nameEditTimers.current.delete(candidate.id);
      }
      const itemController = itemLookupControllersRef.current.get(candidate.id);
      if (itemController) {
        window.clearTimeout(itemController.timeoutId);
        itemController.controller.abort("superseded");
        itemLookupControllersRef.current.delete(candidate.id);
      }
      itemLookupRequestKeysRef.current.delete(candidate.id);
      if (
        itemTimer !== undefined ||
        itemController ||
        activeLookupKeysRef.current.has(candidate.id)
      ) {
        activeLookupKeysRef.current.delete(candidate.id);
        nameEditRevisions.current.set(
          candidate.id,
          (nameEditRevisions.current.get(candidate.id) ?? 0) + 1
        );
      }
    }

    noteLookupTargetIdsRef.current = new Set(candidates.map((c) => c.id));
    activeLookupKeysRef.current.add("__meal_note__");
    syncPendingLookupState();
    noteLookupTimerRef.current = window.setTimeout(() => {
      noteLookupTimerRef.current = null;
      const editSignal = editAbortRef.current.signal;
      const activeCandidates = candidates.filter((c) =>
        noteLookupTargetIdsRef.current.has(c.id)
      );
      if (
        editSignal.aborted ||
        noteLookupRevisionRef.current !== revision ||
        activeCandidates.length === 0
      ) {
        if (
          noteLookupRevisionRef.current === revision &&
          activeLookupKeysRef.current.delete("__meal_note__")
        ) {
          noteLookupTargetIdsRef.current.clear();
          syncPendingLookupState();
        }
        return;
      }
      const lookupController = new AbortController();
      const signal = AbortSignal.any([editSignal, lookupController.signal]);
      const timeoutId = window.setTimeout(() => {
        lookupController.abort("timeout");
        if (editSignal.aborted || noteLookupRevisionRef.current !== revision)
          return;
        if (noteLookupControllerRef.current?.controller === lookupController) {
          noteLookupControllerRef.current = null;
        }
        noteLookupTargetIdsRef.current.clear();
        activeLookupKeysRef.current.delete("__meal_note__");
        syncPendingLookupState();
      }, NUTRITION_ENRICH_TIMEOUT_MS);
      noteLookupControllerRef.current = {
        controller: lookupController,
        timeoutId,
      };
      void enrichUnresolvedMatches(
        activeCandidates.map((c) => c.food),
        activeCandidates.map((c) => c.freshLocal),
        signal,
        plantMilkContext,
        {
          onResolvedItems: (resolved) => {
            for (const item of resolved) {
              if (!item.clean) continue;
              const candidate = activeCandidates[item.index];
              if (candidate) {
                recordCleanServerLookup(
                  candidate.food,
                  plantMilkContext,
                  item.match
                );
              }
            }
          },
        }
      )
        .then((resolvedMatches) => {
          if (signal.aborted || noteLookupRevisionRef.current !== revision)
            return;
          const byId = new Map(
            activeCandidates.map((c, idx) => [
              c.id,
              {
                food: c.food,
                seedMatchRef: c.seedMatchRef,
                match: resolvedMatches[idx] ?? c.freshLocal,
              },
            ])
          );
          const profileUpdates: Array<{
            id: string;
            unit: PortionUnit;
            hasPortion: boolean;
            profile: NutritionMatch["profile"];
          }> = [];
          setCommittedItems((current) =>
            current.map((item) => {
              if (!noteLookupTargetIdsRef.current.has(item.id)) return item;
              const entry = byId.get(item.id);
              if (!entry) return item;
              if (!hasKnownPortion(item)) return item;
              if (item.displayName !== entry.food.displayName) return item;
              const matchUnchanged =
                (item.nutritionMatch ?? null) === entry.seedMatchRef ||
                Boolean(
                  entry.seedMatchRef?.profile?.id.startsWith(
                    `${CATALOG_PROFILE_ID_PREFIX}cfs-hk-frl-`
                  ) &&
                  item.nutritionMatch?.profile?.id ===
                    entry.seedMatchRef.profile.id
                );
              if (!matchUnchanged) return item;
              if (
                nameEditTimers.current.has(item.id) ||
                activeLookupKeysRef.current.has(item.id)
              ) {
                return item;
              }
              const entryEff = effectivePortion(entry.food);
              const itemEff = effectivePortion(item);
              const unitCompatible =
                item.unit === entry.food.unit ||
                (isValidPortionAnchor(item.portionAnchor) &&
                  entryEff !== null &&
                  item.portionAnchor.unit === entryEff.unit);
              if (!unitCompatible) return item;
              if (
                entryEff?.unit === "piece" &&
                (!itemEff ||
                  itemEff.unit !== "piece" ||
                  itemEff.portionMax > 1 !== entryEff.portionMax > 1)
              ) {
                return item;
              }
              if (
                item.userMilkTypeChoice ||
                item.suspectedDuplicateMilk === true
              )
                return item;
              if (contradictoryDairyMilkLabel(item, mealContextRef.current))
                return item;
              if (milkNeedsTypeConfirmation(item, mealContextRef.current))
                return item;
              const prevProfileId = item.nutritionMatch?.profile?.id ?? null;
              const nextItem = applyResolvedNutritionMatch(item, entry.match);
              if (
                (nextItem.nutritionMatch?.profile?.id ?? null) !== prevProfileId
              ) {
                profileUpdates.push({
                  id: nextItem.id,
                  unit: nextItem.unit,
                  hasPortion: hasKnownPortion(nextItem),
                  profile: nextItem.nutritionMatch?.profile ?? null,
                });
              }
              return nextItem;
            })
          );
          for (const update of profileUpdates) {
            setItemUnitMemory(
              update.id,
              reconcileUnitMemoryWithProfile(
                unitPortionMemoryRef.current[update.id],
                update.unit,
                update.hasPortion,
                update.profile
              )
            );
          }
        })
        .catch(() => {})
        .finally(() => {
          window.clearTimeout(timeoutId);
          if (
            noteLookupControllerRef.current?.controller === lookupController
          ) {
            noteLookupControllerRef.current = null;
          }
          if (noteLookupRevisionRef.current === revision) {
            noteLookupTargetIdsRef.current.clear();
            activeLookupKeysRef.current.delete("__meal_note__");
            syncPendingLookupState();
          }
        });
    }, 350);
  }, [
    mealNote,
    stage,
    initialProviderMode,
    activeMode,
    plantMilkContext,
    nutritionProvider,
    applyResolvedNutritionMatch,
    recordCleanServerLookup,
    setItemUnitMemory,
    syncPendingLookupState,
  ]);

  const handleFileSelected = (nextFile: File | null) => {
    analyzeAbortRef.current?.abort("superseded");
    analyzeAbortRef.current = null;
    cancelInitialEnrichment();
    editAbortRef.current.abort();
    editAbortRef.current = new AbortController();
    clearAllEditLookups();
    setAppError(null);
    setPreviewFailed(false);
    setAnalysis(null);
    setAnalysisProvenance(null);
    setAnalysisOriginalItems(undefined);
    setOriginalEnrichmentContext(null);
    updateUnitPortionMemory({});
    clearLookupSessionCache();
    clearPortionPreview();
    setCommittedItems([]);

    if (!nextFile) {
      onPhotoSelected?.(null);
      setFile(null);
      setPreviewUrl(null);
      setStage("input");
      return;
    }
    if (
      nextFile.size === 0 ||
      !inferSupportedImageMimeType(nextFile.name, nextFile.type)
    ) {
      onPhotoSelected?.(null);
      setFile(null);
      setPreviewUrl(null);
      setAppError(getError("invalid_file"));
      setStage("input");
      return;
    }
    if (nextFile.size > MAX_IMAGE_BYTES) {
      onPhotoSelected?.(null);
      setFile(null);
      setPreviewUrl(null);
      setAppError(getError("file_too_large"));
      setStage("input");
      return;
    }

    try {
      setPreviewUrl(URL.createObjectURL(nextFile));
    } catch {
      onPhotoSelected?.(null);
      setFile(null);
      setPreviewUrl(null);
      setPreviewFailed(true);
      setAppError(getError("image_read_failed"));
      setStage("input");
      return;
    }

    setFile(nextFile);
    onPhotoSelected?.(nextFile);
    setStage("input");
  };

  const cancelAnalyze = () => {
    analyzeAbortRef.current?.abort("cancelled");
    analyzeAbortRef.current = null;
    setStage("input");
    setAppError(null);
  };

  const analyze = async (forceDemo = false) => {
    if (analyzeAbortRef.current) return;
    if (!file) {
      setAppError(getError("missing_image"));
      setStage("input");
      return;
    }

    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    cancelInitialEnrichment();
    clearAllEditLookups();

    const demoRequest = initialProviderMode === "demo" || forceDemo;
    setActiveMode(demoRequest ? "demo" : "live");
    setStage("analyzing");
    setAppError(null);
    setAnalysisOriginalItems(undefined);
    setOriginalEnrichmentContext(null);
    updateUnitPortionMemory({});
    clearLookupSessionCache();
    clearPortionPreview();

    const timeoutId = window.setTimeout(
      () => controller.abort("timeout"),
      OPENAI_HTTP_TIMEOUT_MS
    );

    try {
      let body: AnalyzeResponse;
      if (demoRequest) {
        let demoProvenance: AnalysisProvenanceMetadata | null = null;
        await delay(DEMO_ANALYZE_DELAY_MS, controller.signal);
        const demoAnalysis = await new DemoFoodVisionProvider().analyzeImage(
          { data: "", mimeType: "image/jpeg" },
          {
            signal: controller.signal,
            onMetadata: (metadata) => {
              demoProvenance = metadata;
            },
          }
        );
        controller.signal.throwIfAborted();
        if (analyzeAbortRef.current !== controller) return;
        body = {
          analysis: preparePhotoMilkAnalysis(demoAnalysis),
          analysisProvenance: demoProvenance,
          mode: "demo",
        };
      } else {
        const formData = new FormData();
        formData.set("image", file);
        // One ID per explicit analysis action. Transport replays of this POST
        // must not reserve or invoke the paid provider a second time.
        formData.set("attemptId", crypto.randomUUID());
        if (
          new URLSearchParams(window.location.search).get("qaSuspectedMilk") ===
          "1"
        ) {
          formData.set("qaSuspectedMilk", "1");
        }

        const response = await authorizedFetch("/api/analyze", {
          method: "POST",
          body: formData,
          signal: controller.signal,
        });
        body = (await response.json()) as AnalyzeResponse;
        controller.signal.throwIfAborted();
        if (analyzeAbortRef.current !== controller) return;

        if (!response.ok) {
          const code =
            typeof body.error?.code === "string" ? body.error.code : "unknown";
          throw getError(code);
        }
      }

      const parsed = foodAnalysisSchema.safeParse(body.analysis);
      if (!parsed.success) throw getError("invalid_response");
      const recognized = preparePhotoMilkAnalysis(parsed.data);

      const responseMode = body.mode === "live" ? "live" : "demo";
      setActiveMode(responseMode);
      setAnalysis(recognized);
      setAnalysisProvenance(
        readAnalysisProvenance(body.analysisProvenance, responseMode)
      );

      if (recognized.analysisStatus === "unable_to_identify") {
        setAnalysisOriginalItems(undefined);
        setCommittedItems([]);
        setStage("unable");
      } else {
        const photoContext = mealPlantMilkContext({
          analysis: recognized,
          mealNote: mealContextRef.current.mealNote,
        });
        const photoFoods = recognized.foods.map((food) => ({
          ...food,
          entrySource: "photo" as const,
        }));
        const localMatches = photoFoods.map((food) =>
          hasKnownPortion(food)
            ? nutritionProvider.resolve(food, photoContext)
            : null
        );
        const initialItems = createEditableFoodItems(
          recognized.foods,
          localMatches
        ).map((item) => ({ ...item, entrySource: "photo" as const }));
        setAnalysisOriginalItems(initialItems);
        setCommittedItems(initialItems);
        setStage("result");
        if (responseMode === "live") {
          runInitialEnrichment(initialItems, photoContext);
        }
      }
    } catch (error) {
      if (analyzeAbortRef.current !== controller) return;
      if (controller.signal.aborted) {
        if (analyzeAbortOutcome(controller.signal.reason) === "timeout") {
          setAppError(getError("network_timeout"));
          setStage("error");
        }
        return;
      }

      const safeError =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
          ? getError(error.code)
          : getError("unknown");
      setAppError(safeError);
      setStage("error");
    } finally {
      window.clearTimeout(timeoutId);
      if (analyzeAbortRef.current === controller) {
        analyzeAbortRef.current = null;
      }
    }
  };

  const reset = () => {
    if (onExit) {
      onExit();
      return;
    }
    cancelInitialEnrichment();
    editAbortRef.current.abort();
    editAbortRef.current = new AbortController();
    analyzeAbortRef.current?.abort("cancelled");
    analyzeAbortRef.current = null;
    clearAllEditLookups();
    setStage("input");
    setFile(null);
    setPreviewUrl(null);
    setPreviewFailed(false);
    setAnalysis(null);
    setAnalysisProvenance(null);
    setAnalysisOriginalItems(undefined);
    setOriginalEnrichmentContext(null);
    updateUnitPortionMemory({});
    clearLookupSessionCache();
    clearPortionPreview();
    setCommittedItems([]);
    setAppError(null);
    setActiveMode(initialProviderMode);
  };

  const startManual = () => {
    cancelInitialEnrichment();
    editAbortRef.current.abort();
    editAbortRef.current = new AbortController();
    analyzeAbortRef.current?.abort("cancelled");
    analyzeAbortRef.current = null;
    clearAllEditLookups();
    clearPortionPreview();
    setAnalysis(null);
    setAnalysisProvenance(null);
    setAnalysisOriginalItems(undefined);
    setOriginalEnrichmentContext(null);
    updateUnitPortionMemory({});
    clearLookupSessionCache();
    setCommittedItems([createManualItem()]);
    setActiveMode("manual");
    setStage("result");
  };

  const updateItem = (
    id: string,
    update: (item: EditableFoodItem) => EditableFoodItem
  ) => {
    setCommittedItems((current) =>
      current.map((item) => (item.id === id ? update(item) : item))
    );
  };

  const invalidateNameLookup = (id: string) => {
    const timer = nameEditTimers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      nameEditTimers.current.delete(id);
    }
    clearItemLookupController(id);
    itemLookupRequestKeysRef.current.delete(id);
    if (activeLookupKeysRef.current.delete(id)) {
      syncPendingLookupState();
    }
    const revision = (nameEditRevisions.current.get(id) ?? 0) + 1;
    nameEditRevisions.current.set(id, revision);
    return revision;
  };

  const scheduleItemServerLookup = (
    id: string,
    targetFood: EditableFoodItem & { portionMin: number; portionMax: number },
    localMatch: NutritionMatch,
    revision: number,
    debounceMs: number
  ) => {
    activeLookupKeysRef.current.add(id);
    itemLookupRequestKeysRef.current.set(
      id,
      serverLookupRequestKey(targetFood, mealContextRef.current)
    );
    syncPendingLookupState();

    const run = () => {
      nameEditTimers.current.delete(id);
      const editSignal = editAbortRef.current.signal;
      const lookupNoteRevision = noteLookupRevisionRef.current;
      const lookupController = new AbortController();
      const signal = AbortSignal.any([editSignal, lookupController.signal]);
      const timeoutId = window.setTimeout(() => {
        lookupController.abort("timeout");
        if (
          editSignal.aborted ||
          nameEditRevisions.current.get(id) !== revision
        )
          return;
        if (
          itemLookupControllersRef.current.get(id)?.controller ===
          lookupController
        ) {
          itemLookupControllersRef.current.delete(id);
        }
        itemLookupRequestKeysRef.current.delete(id);
        if (activeLookupKeysRef.current.delete(id)) {
          syncPendingLookupState();
        }
      }, NUTRITION_ENRICH_TIMEOUT_MS);
      itemLookupControllersRef.current.set(id, {
        controller: lookupController,
        timeoutId,
      });
      const lookupContext = mealContextRef.current;
      void resolveNutritionMatchWithFallback(
        targetFood,
        localMatch,
        signal,
        lookupContext,
        {
          onResolvedItems: (resolved) => {
            const settled = resolved[0];
            if (settled?.clean) {
              recordCleanServerLookup(targetFood, lookupContext, settled.match);
            }
          },
        }
      )
        .then((resolvedMatch) => {
          if (
            signal.aborted ||
            nameEditRevisions.current.get(id) !== revision ||
            noteLookupRevisionRef.current !== lookupNoteRevision
          ) {
            return;
          }
          let profileUpdate: {
            unit: PortionUnit;
            hasPortion: boolean;
            profile: NutritionMatch["profile"];
          } | null = null;
          updateItem(id, (item) => {
            if (!hasKnownPortion(item)) return item;
            if (
              item.displayName !== targetFood.displayName ||
              item.unit !== targetFood.unit
            )
              return item;
            const targetEff = effectivePortion(targetFood);
            const itemEff = effectivePortion(item);
            if (
              targetEff?.unit === "piece" &&
              (!itemEff ||
                itemEff.unit !== "piece" ||
                itemEff.portionMax > 1 !== targetEff.portionMax > 1)
            ) {
              return item;
            }
            if (item.userMilkTypeChoice) return item;
            if (item.suspectedDuplicateMilk === true) return item;
            if (contradictoryDairyMilkLabel(item, mealContextRef.current))
              return item;
            if (milkNeedsTypeConfirmation(item, mealContextRef.current))
              return item;
            const prevProfileId = item.nutritionMatch?.profile?.id ?? null;
            const nextItem = applyResolvedNutritionMatch(item, resolvedMatch);
            if (
              (nextItem.nutritionMatch?.profile?.id ?? null) !== prevProfileId
            ) {
              profileUpdate = {
                unit: nextItem.unit,
                hasPortion: hasKnownPortion(nextItem),
                profile: nextItem.nutritionMatch?.profile ?? null,
              };
            }
            return nextItem;
          });
          if (profileUpdate) {
            const update: {
              unit: PortionUnit;
              hasPortion: boolean;
              profile: NutritionMatch["profile"];
            } = profileUpdate;
            setItemUnitMemory(
              id,
              reconcileUnitMemoryWithProfile(
                unitPortionMemoryRef.current[id],
                update.unit,
                update.hasPortion,
                update.profile
              )
            );
          }
        })
        .catch(() => {})
        .finally(() => {
          window.clearTimeout(timeoutId);
          if (
            itemLookupControllersRef.current.get(id)?.controller ===
            lookupController
          ) {
            itemLookupControllersRef.current.delete(id);
          }
          if (nameEditRevisions.current.get(id) === revision) {
            itemLookupRequestKeysRef.current.delete(id);
            if (activeLookupKeysRef.current.delete(id)) {
              syncPendingLookupState();
            }
          }
        });
    };

    if (debounceMs > 0) {
      const timer = window.setTimeout(run, debounceMs);
      nameEditTimers.current.set(id, timer);
    } else {
      run();
    }
  };
  useLayoutEffect(() => {
    resumePendingLookupRef.current = (id, food, localMatch) => {
      const revision = invalidateNameLookup(id);
      scheduleItemServerLookup(id, food, localMatch, revision, 0);
    };
  });

  const handleNameChange = (
    id: string,
    name: string,
    milkChoice?: Exclude<PhotoMilkChoiceId, "other">
  ) => {
    clearPortionPreview(id);
    prunePendingEnrichmentTarget(id);
    const revision = invalidateNameLookup(id);
    const currentItem = itemsRef.current.find((item) => item.id === id);
    if (!currentItem) return;
    if (
      normalizeFoodName(currentItem.displayName) !== normalizeFoodName(name)
    ) {
      setItemUnitMemory(id, undefined);
    }
    const effectiveMilkChoice = milkChoice ?? photoMilkChoiceByLabel(name)?.id;
    const seeded = effectiveMilkChoice
      ? {
          ...currentItem,
          userMilkTypeChoice: effectiveMilkChoice,
          otherMilkNotice: undefined,
        }
      : {
          ...currentItem,
          userMilkTypeChoice: undefined,
          otherMilkNotice: undefined,
        };
    const renamed = renameFoodItem(
      seeded,
      name,
      originalFoods.get(id) ??
        initialDraft?.originalItems.find((food) => food.id === id)
    );
    const nextFood = {
      ...renamed,
      uncertaintyReasons: renamed.uncertaintyReasons.filter(
        (reason) => reason !== PHOTO_MILK_OTHER_REASON
      ),
    };
    const cachedMatch =
      hasKnownPortion(currentItem) &&
      hasKnownPortion(nextFood) &&
      canReuseNutritionMatchForNameEdit(
        currentItem,
        nextFood,
        currentItem.nutritionMatch
      )
        ? currentItem.nutritionMatch
        : null;
    const localMatch =
      name.trim() && hasKnownPortion(nextFood)
        ? nutritionProvider.resolve(nextFood, mealContextRef.current)
        : null;
    const match = cachedMatch ?? localMatch;

    updateItem(id, () => ({
      ...nextFood,
      normalizedName: normalizedNameForMatch(name, match),
      nutritionMatch: match,
    }));

    if (
      initialProviderMode !== "live" ||
      activeMode === "demo" ||
      !localMatch ||
      cachedMatch ||
      !hasKnownPortion(nextFood) ||
      !needsServerCatalogCheck(nextFood, localMatch, mealContextRef.current)
    ) {
      return;
    }

    scheduleItemServerLookup(id, nextFood, localMatch, revision, 350);
  };

  const handleMilkChoice = (id: string, choiceId: PhotoMilkChoiceId) => {
    const choice = PHOTO_MILK_CHOICES.find((item) => item.id === choiceId);
    if (!choice) return;
    if (choice.id === "other") {
      clearPortionPreview(id);
      prunePendingEnrichmentTarget(id);
      const currentItem = itemsRef.current.find((item) => item.id === id);
      if (currentItem) {
        setItemUnitMemory(
          id,
          reconcileUnitMemoryWithProfile(
            unitPortionMemoryRef.current[id],
            currentItem.unit,
            hasKnownPortion(currentItem),
            null
          )
        );
      }
      updateItem(id, (item) => {
        const original =
          originalFoods.get(id) ??
          initialDraft?.originalItems.find((food) => food.id === id);
        const resetExplicitName = Boolean(
          photoMilkChoiceByLabel(item.displayName)
        );
        const fallbackDisplayName =
          original && !photoMilkChoiceByLabel(original.displayName)
            ? original.displayName
            : "牛奶";
        const fallbackNormalizedName =
          original && !photoMilkChoiceByLabel(original.displayName)
            ? original.normalizedName
            : "milk";
        const next = {
          ...item,
          ...(resetExplicitName
            ? {
                displayName: fallbackDisplayName,
                normalizedName: fallbackNormalizedName,
              }
            : {}),
          userMilkTypeChoice: "other" as const,
          otherMilkNotice: PHOTO_MILK_OTHER_REASON,
          uncertaintyReasons: item.uncertaintyReasons.filter(
            (reason) => reason !== PHOTO_MILK_OTHER_REASON
          ),
        };
        return {
          ...next,
          nutritionMatch: hasKnownPortion(next)
            ? nutritionProvider.resolve(next, mealContextRef.current)
            : item.nutritionMatch,
        };
      });
      return;
    }
    handleNameChange(id, choice.displayName, choice.id);
  };

  const handleConfirmSeparateMilk = (id: string) => {
    const pending = portionPreviewsRef.current[id];
    if (pending && pending.valid) {
      handlePortionChange(id, pending.field, pending.value, pending.peerAnchor);
    } else {
      clearPortionPreview(id);
    }
    const currentItem = itemsRef.current.find((item) => item.id === id);
    if (!currentItem || currentItem.suspectedDuplicateMilk !== true) return;
    const nextFood: EditableFoodItem = { ...currentItem };
    delete nextFood.suspectedDuplicateMilk;

    prunePendingEnrichmentTarget(id);
    const revision = invalidateNameLookup(id);

    const localMatch =
      nextFood.displayName.trim() && hasKnownPortion(nextFood)
        ? nutritionProvider.resolve(nextFood, mealContextRef.current)
        : null;
    const needsLookup = Boolean(
      initialProviderMode === "live" &&
      activeMode !== "demo" &&
      localMatch &&
      hasKnownPortion(nextFood) &&
      needsServerCatalogCheck(nextFood, localMatch, mealContextRef.current)
    );
    const cachedLookup =
      needsLookup && localMatch && hasKnownPortion(nextFood)
        ? findCachedServerLookup(nextFood, localMatch, mealContextRef.current)
        : null;

    const appliedItem: EditableFoodItem = cachedLookup?.skip
      ? applyResolvedNutritionMatch(nextFood, cachedLookup.match)
      : {
          ...nextFood,
          nutritionMatch: localMatch,
        };

    const profileSettled = Boolean(cachedLookup?.skip || !needsLookup);
    if (
      profileSettled &&
      (appliedItem.nutritionMatch?.profile?.id ?? null) !==
        (currentItem.nutritionMatch?.profile?.id ?? null)
    ) {
      setItemUnitMemory(
        id,
        reconcileUnitMemoryWithProfile(
          unitPortionMemoryRef.current[id],
          appliedItem.unit,
          hasKnownPortion(appliedItem),
          appliedItem.nutritionMatch?.profile ?? null
        )
      );
    }

    updateItem(id, () => appliedItem);

    if (
      !needsLookup ||
      !localMatch ||
      !hasKnownPortion(nextFood) ||
      cachedLookup?.skip
    ) {
      return;
    }

    scheduleItemServerLookup(id, nextFood, localMatch, revision, 0);
  };

  const handlePortionPreview = (
    id: string,
    field: "portionMin" | "portionMax",
    preview: PortionPreviewUpdate | null,
    peerAnchor?: number | null
  ) => {
    if (preview === null) {
      if (portionPreviewsRef.current[id]?.field !== field) return;
      clearPortionPreview(id);
      return;
    }
    if (preview.valid && preview.value !== null) {
      // Unify valid portion preview with committed state & debounced lookup so
      // preview -> blur -> flush -> save -> draft reload stay strictly consistent.
      handlePortionChange(id, field, preview.value, peerAnchor);
      return;
    }
    // Keep temporarily empty or invalid inputs in the preview ref only:
    // do not mutate committed items or invalidate manual calories until blur/flush.
    portionPreviewsRef.current = {
      ...portionPreviewsRef.current,
      [id]: { field, ...preview, peerAnchor },
    };
  };

  const handlePortionChange = (
    id: string,
    field: "portionMin" | "portionMax",
    value: number | null,
    peerAnchor?: number | null
  ) => {
    clearPortionPreview(id);
    if (value !== null && (!Number.isFinite(value) || value <= 0)) return;
    const normalizedValue =
      value === null ? null : normalizePortionNumber(value);
    const currentItem = itemsRef.current.find((item) => item.id === id);
    if (!currentItem) return;
    if (normalizedValue === null) {
      const hadPendingLookup =
        nameEditTimers.current.has(id) || activeLookupKeysRef.current.has(id);
      const alreadyUserCleared =
        unitPortionMemoryRef.current[id]?.unknownReason === "user_cleared";
      if (
        currentItem.portionMin === null &&
        currentItem.portionMax === null &&
        currentItem.nutritionMatch === null &&
        !hadPendingLookup &&
        alreadyUserCleared
      ) {
        return;
      }
      prunePendingEnrichmentTarget(id);
      invalidateNameLookup(id);
      setItemUnitMemory(id, markUserClearedPortionMemory());
      updateItem(id, (item) => ({
        ...clearPortionAnchor(item),
        portionMin: null,
        portionMax: null,
        originalPortionMin: null,
        originalPortionMax: null,
        nutritionMatch: null,
      }));
      return;
    }

    const hadPendingLookup =
      nameEditTimers.current.has(id) || activeLookupKeysRef.current.has(id);
    const hadKnownPortion = hasKnownPortion(currentItem);
    const { portionMin, portionMax } = computePortionRange(
      currentItem,
      field,
      normalizedValue,
      peerAnchor
    );
    const portionChanged =
      portionMin !== currentItem.portionMin ||
      portionMax !== currentItem.portionMax;
    const currentEff = effectivePortion(currentItem);
    const pieceBoundaryCrossed =
      portionChanged &&
      currentEff !== null &&
      (currentEff.unit === "piece" && currentEff.portionMax > 1) !==
        (currentItem.unit === "piece" && portionMax > 1);
    const piecePackBoundaryCrossed =
      pieceBoundaryCrossed &&
      (Boolean(
        currentItem.nutritionMatch?.profile?.id.startsWith(
          CATALOG_PROFILE_ID_PREFIX
        )
      ) ||
        !currentItem.nutritionMatch?.includedInTotal ||
        nutritionPendingRef.current ||
        noteLookupTargetIdsRef.current.has(id) ||
        Boolean(currentItem.notes?.trim()));

    const nextFood = portionChanged
      ? {
          ...clearPortionAnchor(currentItem),
          portionMin,
          portionMax,
          originalPortionMin: portionMin,
          originalPortionMax: portionMax,
        }
      : {
          ...currentItem,
          portionMin,
          portionMax,
        };
    const nextRequestKey = serverLookupRequestKey(
      nextFood,
      mealContextRef.current
    );
    const sameLookupInFlight =
      !portionChanged &&
      hadPendingLookup &&
      itemLookupRequestKeysRef.current.get(id) === nextRequestKey;
    const shouldRecomputeMatch =
      !currentItem.nutritionMatch ||
      !hadKnownPortion ||
      piecePackBoundaryCrossed ||
      (hadPendingLookup && !sameLookupInFlight);
    if (!portionChanged && !shouldRecomputeMatch) return;

    if (portionChanged) {
      const { profile: currentProfile } = resolveTrustedUnitProfile(
        currentItem,
        {
          provider: nutritionProvider,
          mealContext: mealContextRef.current,
          memory: unitPortionMemoryRef.current[id],
        }
      );
      setItemUnitMemory(
        id,
        pruneConvertibleUnitMemory(
          unitPortionMemoryRef.current[id],
          currentItem.unit,
          currentProfile
        )
      );
    }
    const localMatch = nextFood.displayName.trim()
      ? nutritionProvider.resolve(nextFood, mealContextRef.current)
      : null;
    const needsLookup = Boolean(
      shouldRecomputeMatch &&
      initialProviderMode === "live" &&
      activeMode !== "demo" &&
      localMatch &&
      needsServerCatalogCheck(nextFood, localMatch, mealContextRef.current)
    );
    const cachedLookup =
      needsLookup && localMatch
        ? findCachedServerLookup(nextFood, localMatch, mealContextRef.current)
        : null;
    const nextMatch = shouldRecomputeMatch
      ? cachedLookup?.skip
        ? cachedLookup.match
        : localMatch
      : currentItem.nutritionMatch;
    if (shouldRecomputeMatch) {
      prunePendingEnrichmentTarget(id);
    }

    updateItem(id, () => ({
      ...nextFood,
      nutritionMatch: nextMatch,
    }));

    if (!needsLookup || !localMatch || cachedLookup?.skip) {
      if (hadPendingLookup && !sameLookupInFlight) invalidateNameLookup(id);
      return;
    }

    const revision = invalidateNameLookup(id);
    scheduleItemServerLookup(id, nextFood, localMatch, revision, 250);
  };

  const handleUnitChange = (id: string, unit: PortionUnit) => {
    const pending = portionPreviewsRef.current[id];
    if (pending && pending.valid) {
      handlePortionChange(id, pending.field, pending.value, pending.peerAnchor);
    } else {
      clearPortionPreview(id);
    }
    const revision = invalidateNameLookup(id);
    const currentItem = itemsRef.current.find((item) => item.id === id);
    if (!currentItem) return;
    const itemUnitMemory = unitPortionMemoryRef.current[id];
    const { profile, match: existingMatch } = resolveTrustedUnitProfile(
      currentItem,
      {
        provider: nutritionProvider,
        mealContext: mealContextRef.current,
        memory: itemUnitMemory,
      }
    );
    const originalItem =
      (analysisOriginalItems ?? initialDraft?.originalItems)?.find(
        (orig) => orig.id === id
      ) ??
      originalFoods.get(id) ??
      null;
    const { item: converted, memory: nextMemory } =
      convertPortionUnitWithMemory(currentItem, unit, profile, {
        memory: unitPortionMemoryRef.current[id],
        originalItem,
      });
    setItemUnitMemory(id, nextMemory);
    const keepsExistingProfile = Boolean(
      hasKnownPortion(converted) &&
      existingMatch?.includedInTotal &&
      (existingMatch.profile?.gramsPerUnit[unit] ||
        existingMatch.profile?.nutrientsPerUnit?.[unit])
    );
    if (!keepsExistingProfile) {
      prunePendingEnrichmentTarget(id);
    }
    const localMatch = keepsExistingProfile
      ? existingMatch
      : converted.displayName.trim() && hasKnownPortion(converted)
        ? nutritionProvider.resolve(converted, mealContextRef.current)
        : null;
    const needsLookup = Boolean(
      !keepsExistingProfile &&
      initialProviderMode === "live" &&
      activeMode !== "demo" &&
      localMatch &&
      hasKnownPortion(converted) &&
      needsServerCatalogCheck(converted, localMatch, mealContextRef.current)
    );
    const cachedLookup =
      needsLookup && localMatch && hasKnownPortion(converted)
        ? findCachedServerLookup(converted, localMatch, mealContextRef.current)
        : null;
    const appliedItem = cachedLookup?.skip
      ? reconcilePortionAnchorWithProfile(
          {
            ...converted,
            nutritionMatch: cachedLookup.match,
          },
          cachedLookup.match.profile,
          { reprojectOnProfileChange: true, preserveOnUnresolved: true }
        ).item
      : {
          ...converted,
          nutritionMatch: localMatch,
        };
    if (
      cachedLookup?.skip &&
      (appliedItem.nutritionMatch?.profile?.id ?? null) !==
        (existingMatch?.profile?.id ?? null)
    ) {
      setItemUnitMemory(
        id,
        reconcileUnitMemoryWithProfile(
          unitPortionMemoryRef.current[id],
          appliedItem.unit,
          hasKnownPortion(appliedItem),
          appliedItem.nutritionMatch?.profile ?? null
        )
      );
    }

    updateItem(id, () => appliedItem);

    if (
      !needsLookup ||
      !localMatch ||
      !hasKnownPortion(converted) ||
      cachedLookup?.skip
    ) {
      return;
    }

    scheduleItemServerLookup(id, converted, localMatch, revision, 0);
  };

  const handlePreset = (id: string, preset: PortionPreset) => {
    const pending = portionPreviewsRef.current[id];
    if (pending && pending.valid) {
      handlePortionChange(id, pending.field, pending.value, pending.peerAnchor);
    } else {
      clearPortionPreview(id);
    }
    const currentItem = itemsRef.current.find((item) => item.id === id);
    if (!currentItem) return;
    const hadPendingLookup =
      nameEditTimers.current.has(id) || activeLookupKeysRef.current.has(id);
    const hadKnownPortion = hasKnownPortion(currentItem);
    const { profile } = resolveTrustedUnitProfile(currentItem, {
      provider: nutritionProvider,
      mealContext: mealContextRef.current,
      memory: unitPortionMemoryRef.current[id],
    });
    const nextFood = applyPortionPreset(currentItem, preset, profile);
    setItemUnitMemory(
      id,
      pruneConvertibleUnitMemory(
        unitPortionMemoryRef.current[id],
        nextFood.unit,
        profile
      )
    );
    const currentEff = effectivePortion(currentItem);
    const nextEff = effectivePortion(nextFood);
    const pieceBoundaryCrossed =
      currentEff?.unit === "piece" &&
      nextEff?.unit === "piece" &&
      currentEff.portionMax > 1 !== nextEff.portionMax > 1;
    const piecePackBoundaryCrossed =
      pieceBoundaryCrossed &&
      (Boolean(
        currentItem.nutritionMatch?.profile?.id.startsWith(
          CATALOG_PROFILE_ID_PREFIX
        )
      ) ||
        !currentItem.nutritionMatch?.includedInTotal ||
        nutritionPendingRef.current ||
        noteLookupTargetIdsRef.current.has(id) ||
        Boolean(currentItem.notes?.trim()));

    const shouldRecomputeMatch =
      !currentItem.nutritionMatch ||
      !hadKnownPortion ||
      piecePackBoundaryCrossed ||
      hadPendingLookup;
    const localMatch =
      nextFood.displayName.trim() && hasKnownPortion(nextFood)
        ? nutritionProvider.resolve(nextFood, mealContextRef.current)
        : null;
    const needsLookup = Boolean(
      shouldRecomputeMatch &&
      initialProviderMode === "live" &&
      activeMode !== "demo" &&
      localMatch &&
      hasKnownPortion(nextFood) &&
      needsServerCatalogCheck(nextFood, localMatch, mealContextRef.current)
    );
    const cachedLookup =
      needsLookup && localMatch && hasKnownPortion(nextFood)
        ? findCachedServerLookup(nextFood, localMatch, mealContextRef.current)
        : null;

    if (shouldRecomputeMatch) {
      prunePendingEnrichmentTarget(id);
    }

    updateItem(id, () => ({
      ...nextFood,
      nutritionMatch: shouldRecomputeMatch
        ? cachedLookup?.skip
          ? cachedLookup.match
          : localMatch
        : currentItem.nutritionMatch,
    }));

    if (
      !needsLookup ||
      !localMatch ||
      !hasKnownPortion(nextFood) ||
      cachedLookup?.skip
    ) {
      if (hadPendingLookup) invalidateNameLookup(id);
      return;
    }

    const revision = invalidateNameLookup(id);
    scheduleItemServerLookup(id, nextFood, localMatch, revision, 250);
  };

  useLayoutEffect(() => {
    if (!flushEditorRef) return;
    flushEditorRef.current = () => {
      const pendingEntries = Object.entries(portionPreviewsRef.current);
      const invalidPortion = pendingEntries.some(([, entry]) => !entry.valid);
      const currentContext = mealContextRef.current;
      const guardList = (list: EditableFoodItem[]) =>
        stage === "result"
          ? reapplyPhotoMilkGuard(
              reapplyPlantMilkGuard(list, currentContext, nutritionProvider),
              currentContext,
              nutritionProvider
            )
          : list;
      if (invalidPortion) {
        return {
          items: guardList(itemsRef.current),
          mode: activeMode,
          nutritionPending:
            nutritionPendingRef.current || activeLookupKeysRef.current.size > 0,
          invalidPortion: true,
        };
      }
      for (const [id, entry] of pendingEntries) {
        handlePortionChange(id, entry.field, entry.value, entry.peerAnchor);
      }
      return {
        items: guardList(itemsRef.current),
        mode: activeMode,
        nutritionPending:
          nutritionPendingRef.current || activeLookupKeysRef.current.size > 0,
        invalidPortion: false,
      };
    };
    return () => {
      flushEditorRef.current = null;
    };
  });

  const InputContainer = isEmbedded ? "div" : "main";

  return (
    <div className="app-shell">
      {!onExit && <SiteHeader mode={activeMode} />}
      <ModeBanner demoMode={activeMode === "demo" && stage !== "result"} />

      {stage === "input" ? (
        <InputContainer
          className="home-page"
          id={isEmbedded ? undefined : "main-content"}
          tabIndex={isEmbedded ? undefined : -1}
        >
          {appError ? (
            <div className="global-alert" role="alert">
              <AlertIcon />
              <div>
                <strong>{appError.title}</strong>
                <span>{appError.body}</span>
              </div>
            </div>
          ) : null}
          <section className="hero-section">
            <ImageInput
              file={file}
              previewUrl={previewUrl}
              demoMode={activeMode === "demo"}
              previewFailed={previewFailed}
              onFileSelected={handleFileSelected}
              onPreviewError={() => {
                setPreviewFailed(true);
              }}
              onAnalyze={() => void analyze()}
            />
            <HeroCopy embedded={isEmbedded} />
          </section>
          <HowItWorks />
          <button
            className="button button-secondary"
            type="button"
            onClick={startManual}
          >
            手動加入食物
          </button>
        </InputContainer>
      ) : null}

      {stage === "analyzing" ? (
        <LoadingView
          embedded={isEmbedded}
          previewUrl={previewUrl}
          previewFailed={previewFailed}
          isHeic={isHeicFile(file?.name ?? "", file?.type)}
          demoMode={activeMode === "demo"}
          onCancel={cancelAnalyze}
        />
      ) : null}

      {stage === "unable" || stage === "error" ? (
        <RecoveryView
          embedded={isEmbedded}
          kind={stage}
          error={appError}
          previewUrl={previewUrl}
          previewFailed={previewFailed}
          isHeic={isHeicFile(file?.name ?? "", file?.type)}
          onRetry={() => void analyze()}
          onReplace={reset}
          onManual={startManual}
          onDemo={() => void analyze(true)}
          showDemoFallback={initialProviderMode === "live"}
        />
      ) : null}

      {stage === "result" ? (
        <ResultView
          embedded={isEmbedded}
          analysis={analysis}
          plantMilkContext={plantMilkContext}
          items={guardedItems}
          unitPortionMemory={unitPortionMemory}
          mode={activeMode}
          nutritionPending={effectiveNutritionPending}
          calorieCorrection={calorieCorrection}
          validationAttempt={validationAttempt}
          previewUrl={previewUrl}
          previewFailed={previewFailed}
          isHeic={isHeicFile(file?.name ?? "", file?.type)}
          onNameChange={handleNameChange}
          onPortionPreview={(id, field, preview, peerAnchor) =>
            handlePortionPreview(id, field, preview, peerAnchor)
          }
          onPortionChange={(id, field, value, peerAnchor) =>
            handlePortionChange(id, field, value, peerAnchor)
          }
          onUnitChange={handleUnitChange}
          onPreset={handlePreset}
          onDelete={(id) => {
            clearPortionPreview(id);
            prunePendingEnrichmentTarget(id);
            invalidateNameLookup(id);
            setItemUnitMemory(id, undefined);
            setCommittedItems((current) =>
              current.filter((item) => item.id !== id)
            );
          }}
          onMilkChoice={handleMilkChoice}
          onConfirmSeparateMilk={handleConfirmSeparateMilk}
          onAdd={() =>
            setCommittedItems((current) => [...current, createManualItem()])
          }
          onReset={onNewMeal ?? reset}
        />
      ) : null}

      {!onExit && <SiteFooter />}
    </div>
  );
}
