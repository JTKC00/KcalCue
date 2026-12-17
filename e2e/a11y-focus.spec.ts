import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import sharp from "sharp";
import { createEditableFoodItems } from "../src/lib/domain/editable-meal";
import {
  foodAnalysisSchema,
  type FoodAnalysis,
} from "../src/lib/domain/food-analysis";

const userId = "22222222-2222-4222-8222-222222222222";

const multiItemAnalysis: FoodAnalysis = foodAnalysisSchema.parse({
  analysisStatus: "success",
  foods: [
    {
      displayName: "白飯",
      normalizedName: "cooked white rice",
      identityLevel: "ingredient",
      portionMin: 150,
      portionMax: 200,
      unit: "g",
      recognitionConfidence: 0.94,
      portionConfidence: 0.72,
      uncertaintyReasons: ["相片無法確認白飯的實際重量。"],
      preparationMethod: "熟",
      visibleIngredients: ["白飯"],
    },
    {
      displayName: "白切雞",
      normalizedName: "poached chicken",
      identityLevel: "dish",
      portionMin: 120,
      portionMax: 160,
      unit: "g",
      recognitionConfidence: 0.9,
      portionConfidence: 0.65,
      uncertaintyReasons: ["未能確認去皮與否。"],
      preparationMethod: "白切",
      visibleIngredients: ["雞肉"],
    },
    {
      displayName: "灼菜心",
      normalizedName: "boiled choy sum",
      identityLevel: "ingredient",
      portionMin: 100,
      portionMax: 140,
      unit: "g",
      recognitionConfidence: 0.92,
      portionConfidence: 0.75,
      uncertaintyReasons: [],
      preparationMethod: "灼",
      visibleIngredients: ["菜心"],
    },
  ],
  uncertaintyReasons: [],
  visibleEvidence: ["白飯", "白切雞", "灼菜心"],
  estimatedInformation: ["估計份量"],
  unknownInformation: [],
});

type StoredRecord = {
  id: string;
  version: number;
  mutationId: string;
  [key: string]: unknown;
};

async function installMockBackend(
  context: BrowserContext,
  jpegBytes: Uint8Array
) {
  const records = new Map<string, StoredRecord>();
  const token = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(
    JSON.stringify({
      sub: userId,
      user_id: userId,
      email: "a11y@example.com",
      email_verified: true,
      iat: Math.floor(Date.now() / 1000),
      auth_time: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      aud: "demo-kcalcue",
      iss: "https://securetoken.google.com/demo-kcalcue",
      firebase: { sign_in_provider: "password" },
    })
  ).toString("base64url")}.test`;

  await context.route(
    "https://identitytoolkit.googleapis.com/**",
    async (route) => {
      const url = route.request().url();
      if (url.includes("sendOobCode"))
        return route.fulfill({ json: { email: "a11y@example.com" } });
      if (url.includes("lookup")) {
        return route.fulfill({
          json: {
            users: [
              {
                localId: userId,
                email: "a11y@example.com",
                emailVerified: true,
                providerUserInfo: [
                  {
                    providerId: "password",
                    email: "a11y@example.com",
                    federatedId: "a11y@example.com",
                  },
                ],
                lastLoginAt: String(Date.now()),
                createdAt: String(Date.now()),
              },
            ],
          },
        });
      }
      return route.fulfill({
        json: {
          localId: userId,
          email: "a11y@example.com",
          idToken: token,
          refreshToken: "test-refresh",
          expiresIn: "3600",
          isNewUser: false,
        },
      });
    }
  );

  await context.route("https://securetoken.googleapis.com/**", (route) =>
    route.fulfill({
      json: {
        user_id: userId,
        id_token: token,
        refresh_token: "test-refresh",
        expires_in: "3600",
        token_type: "Bearer",
        project_id: "demo-kcalcue",
      },
    })
  );

  await context.route("**/api/status", (route) =>
    route.fulfill({ json: { online: true, photoUploadsEnabled: true } })
  );

  await context.route("**/api/analyze", (route) =>
    route.fulfill({ json: { mode: "live", analysis: multiItemAnalysis } })
  );

  await context.route("**/api/nutrition/resolve", (route) =>
    route.fulfill({
      json: {
        provider: "kcalcue-reference",
        matches: createEditableFoodItems(multiItemAnalysis.foods).map(
          (item) => item.nutritionMatch
        ),
      },
    })
  );

  await context.route("**/api/meals**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/meals/photo" && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        contentType: "image/jpeg",
        body: Buffer.from(jpegBytes),
      });
    }
    const uploadMatch = /^\/api\/meals\/([^/]+)\/photo-uploads\/([^/]+)$/.exec(
      url.pathname
    );
    if (uploadMatch && req.method() === "POST") {
      return route.fulfill({
        status: 200,
        json: {
          uploadId: uploadMatch[2],
          state: "staged",
          photoRef: {
            attachmentId: uploadMatch[2],
            generation: "1",
            contentType: "image/jpeg",
            width: 80,
            height: 60,
            byteSize: jpegBytes.byteLength,
          },
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
    }
    if (req.method() === "GET") {
      return route.fulfill({ json: { records: [...records.values()] } });
    }
    if (req.method() === "POST") {
      const input = req.postDataJSON() as StoredRecord;
      const existing = records.get(input.id);
      const photoAction = input.photoAction as
        { kind?: string; uploadId?: string } | undefined;
      const photoRef =
        photoAction?.kind === "attach"
          ? {
              attachmentId: photoAction.uploadId ?? "att-1",
              generation: "1",
              contentType: "image/jpeg",
              width: 80,
              height: 60,
              byteSize: jpegBytes.byteLength,
            }
          : photoAction?.kind === "remove"
            ? null
            : (existing?.photoRef ?? null);
      const saved: StoredRecord = {
        ...input,
        userId,
        version: input.version + 1,
        schemaVersion: 6,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        originalItems: input.items,
        photoRef,
      };
      records.set(input.id, saved);
      return route.fulfill({ json: { record: saved } });
    }
  });
}

async function login(page: Page) {
  await page.getByRole("button", { name: "帳戶與安裝", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Email", exact: true })
    .fill("a11y@example.com");
  await page.getByRole("button", { name: "寄出登入連結", exact: true }).click();
  await expect(page.getByText(/已寄出登入連結/)).toBeVisible();
  await page.goto("/?apiKey=test-firebase-key&oobCode=test-code&mode=signIn");
  await expect(
    page.getByRole("heading", { name: "今日飲食", exact: true })
  ).toBeVisible();
}

type ObscurationViolation = {
  direction: "Tab" | "Shift+Tab";
  step: number;
  tag: string;
  label: string;
  overlay: string;
  overlapPx: number;
};

async function auditEditorKeyboardTraversal(page: Page): Promise<{
  visitedCount: number;
  violations: ObscurationViolation[];
}> {
  const violations: ObscurationViolation[] = [];
  let visitedCount = 0;

  // Focus the first focusable control inside .journal-editor so Tab traversal starts cleanly at the top.
  const focusedFirst = await page.evaluate(() => {
    window.scrollTo(0, 0);
    const editor = document.querySelector(".journal-editor");
    if (!editor) return false;
    const selector =
      'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';
    const candidates = [
      ...editor.querySelectorAll<HTMLElement>(selector),
    ].filter((el) => {
      if (el.hidden || el.closest("[hidden]")) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (!candidates.length) return false;
    candidates[0].focus();
    return true;
  });
  expect(focusedFirst).toBe(true);

  const checkActiveElement = async (
    direction: "Tab" | "Shift+Tab",
    step: number
  ) => {
    const result = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const inEditor = Boolean(el.closest(".journal-editor"));
      const inSaveBar = Boolean(el.closest(".save-bar"));
      const inNav = Boolean(el.closest(".journal-nav"));
      if (!inEditor || inSaveBar || inNav) {
        return {
          inEditor,
          inSaveBar,
          inNav,
          violations: [] as Array<{ overlay: string; overlapPx: number }>,
          tag: el.tagName,
          label: "",
        };
      }

      const rect = el.getBoundingClientRect();
      const overlays: Array<{ name: string; rect: DOMRect }> = [];
      const nav = document.querySelector<HTMLElement>(".journal-nav");
      if (nav)
        overlays.push({
          name: ".journal-nav",
          rect: nav.getBoundingClientRect(),
        });
      const navAdd = document.querySelector<HTMLElement>(
        ".journal-nav .journal-nav-add"
      );
      if (navAdd)
        overlays.push({
          name: ".journal-nav-add",
          rect: navAdd.getBoundingClientRect(),
        });
      const saveBar = document.querySelector<HTMLElement>(
        ".save-bar:not(.is-idle)"
      );
      if (saveBar && getComputedStyle(saveBar).position === "sticky") {
        overlays.push({
          name: ".save-bar",
          rect: saveBar.getBoundingClientRect(),
        });
      }

      const found: Array<{ overlay: string; overlapPx: number }> = [];
      for (const overlay of overlays) {
        const xOverlap = Math.max(
          0,
          Math.min(rect.right, overlay.rect.right) -
            Math.max(rect.left, overlay.rect.left)
        );
        const yOverlap = Math.max(
          0,
          Math.min(rect.bottom, overlay.rect.bottom) -
            Math.max(rect.top, overlay.rect.top)
        );
        if (xOverlap > 0.5 && yOverlap > 0.5) {
          found.push({
            overlay: overlay.name,
            overlapPx: Math.round(yOverlap),
          });
        }
      }

      const label =
        el.getAttribute("aria-label") ||
        el.textContent?.trim().slice(0, 40) ||
        (el as HTMLInputElement).placeholder ||
        el.id ||
        el.className;

      return {
        inEditor,
        inSaveBar,
        inNav,
        violations: found,
        tag: el.tagName,
        label,
      };
    });

    if (!result) return { inEditor: false, inSaveBar: false, inNav: false };
    if (result.inEditor && !result.inSaveBar && !result.inNav) {
      visitedCount++;
      for (const v of result.violations) {
        violations.push({
          direction,
          step,
          tag: result.tag,
          label: result.label,
          overlay: v.overlay,
          overlapPx: v.overlapPx,
        });
      }
    }
    return result;
  };

  // Forward Tab until we enter .save-bar (or reach a safe cap).
  let forwardSteps = 0;
  for (let step = 1; step <= 120; step++) {
    await page.keyboard.press("Tab");
    forwardSteps = step;
    const state = await checkActiveElement("Tab", step);
    if (state.inSaveBar || state.inNav || !state.inEditor) break;
  }

  // Reverse Shift+Tab back through all visited editor controls.
  for (let step = 1; step <= forwardSteps; step++) {
    await page.keyboard.press("Shift+Tab");
    const state = await checkActiveElement("Shift+Tab", step);
    if (!state.inEditor) break;
  }

  return { visitedCount, violations };
}

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`keeps focused controls clear of .save-bar and .journal-nav at ${viewport.name} (${viewport.width}x${viewport.height})`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const jpeg = await sharp({
      create: { width: 80, height: 60, channels: 3, background: "green" },
    })
      .jpeg()
      .toBuffer();
    await installMockBackend(context, jpeg);
    await page.goto("/");
    await login(page);

    // 1. Live AI meal editor (includes .save-review-note in sticky .save-bar).
    await page.getByRole("button", { name: /^AI 相片辨識/ }).click();
    await page
      .locator('input[type="file"]')
      .nth(1)
      .setInputFiles({
        name: "meal.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from(jpeg),
      });
    await page.getByRole("button", { name: "開始分析", exact: true }).click();
    await expect(page.locator(".save-review-note")).toBeVisible();

    const aiSaveBarHeight = await page.evaluate(() =>
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--save-bar-height"
        )
      )
    );
    expect(aiSaveBarHeight).toBeGreaterThan(50);

    const aiAudit = await auditEditorKeyboardTraversal(page);
    expect(aiAudit.visitedCount).toBeGreaterThan(10);
    expect(aiAudit.violations).toEqual([]);

    // Save the meal so we can test the saved meal photo picker (FilePickerButton) and manual edits.
    await page.getByRole("button", { name: "儲存餐點", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "今日飲食", exact: true })
    ).toBeVisible();

    // Closing the editor resets --save-bar-height to 0px.
    const closedSaveBarHeight = await page.evaluate(() =>
      document.documentElement.style
        .getPropertyValue("--save-bar-height")
        .trim()
    );
    expect(closedSaveBarHeight).toBe("0px");

    // 2. Reopen saved meal to verify FilePickerButton focus ring & keyboard activation.
    await page.getByRole("button", { name: "查看／修正", exact: true }).click();
    const photoPickerBtn = page.getByRole("button", {
      name: "附設餐點縮圖",
      exact: true,
    });
    await expect(photoPickerBtn).toBeVisible();

    // Tab until focus lands on the saved meal photo picker button.
    await page.evaluate(() => {
      const note = document.querySelector<HTMLElement>(
        ".journal-editor textarea"
      );
      note?.focus();
    });
    let landed = false;
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press("Tab");
      const isPicker = await photoPickerBtn.evaluate(
        (el) => document.activeElement === el
      );
      if (isPicker) {
        landed = true;
        break;
      }
    }
    expect(landed).toBe(true);

    const focusStyles = await photoPickerBtn.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        tagName: el.tagName,
        type: el.getAttribute("type"),
        focusVisible: el.matches(":focus-visible"),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
        outlineColor: style.outlineColor,
      };
    });
    expect(focusStyles).toEqual({
      tagName: "BUTTON",
      type: "button",
      focusVisible: true,
      outlineStyle: "solid",
      outlineWidth: "3px",
      outlineOffset: "2px",
      outlineColor: "rgb(30, 27, 24)",
    });

    const screenshotDir = process.env.A11Y_SCREENSHOT_DIR;
    if (screenshotDir) {
      await page.screenshot({
        path: `${screenshotDir}/a11y-photo-picker-focus-${viewport.name}.png`,
      });
    }

    // Verify Enter and Space open the native file chooser.
    const [enterChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.keyboard.press("Enter"),
    ]);
    expect(enterChooser).toBeTruthy();

    const [spaceChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.keyboard.press("Space"),
    ]);
    expect(spaceChooser).toBeTruthy();

    // Discard saved meal edit and test the manual meal editor traversal.
    await page.getByRole("button", { name: "放棄修改", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "今日飲食", exact: true })
    ).toBeVisible();

    // 3. Manual meal editor traversal.
    await page.getByRole("button", { name: /^手動記餐/ }).click();
    await page
      .getByRole("combobox", { name: "食物名稱", exact: true })
      .fill("白飯");
    await page.getByRole("button", { name: "新增食物", exact: true }).click();
    await page
      .getByRole("combobox", { name: "食物名稱", exact: true })
      .nth(1)
      .fill("白切雞");

    const manualSaveBarHeight = await page.evaluate(() =>
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--save-bar-height"
        )
      )
    );
    expect(manualSaveBarHeight).toBeGreaterThan(50);

    const manualAudit = await auditEditorKeyboardTraversal(page);
    expect(manualAudit.visitedCount).toBeGreaterThan(10);
    expect(manualAudit.violations).toEqual([]);

    if (screenshotDir) {
      // Focus the meal note textarea near the bottom of the editor to show scroll-padding clearance above .save-bar.
      const note = page.locator(".journal-editor textarea");
      await note.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await page.screenshot({
        path: `${screenshotDir}/a11y-manual-editor-focus-${viewport.name}.png`,
      });
    }
  });

  test(`preserves focus on inline toggles, photo toggles, and draws inset .segment-control focus rings at ${viewport.name} (${viewport.width}x${viewport.height})`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const jpeg = await sharp({
      create: { width: 80, height: 60, channels: 3, background: "green" },
    })
      .jpeg()
      .toBuffer();

    const interactiveAnalysis: FoodAnalysis = foodAnalysisSchema.parse({
      analysisStatus: "success",
      foods: [
        {
          displayName: "白飯",
          normalizedName: "cooked white rice",
          identityLevel: "ingredient",
          portionMin: 150,
          portionMax: 200,
          unit: "g",
          recognitionConfidence: 0.94,
          portionConfidence: 0.72,
          uncertaintyReasons: [],
          preparationMethod: "熟",
          visibleIngredients: ["白飯"],
        },
        {
          displayName: "牛奶",
          normalizedName: "milk",
          identityLevel: "ingredient",
          portionMin: 250,
          portionMax: 250,
          unit: "ml",
          recognitionConfidence: 0.9,
          portionConfidence: 0.75,
          uncertaintyReasons: [],
          visibleIngredients: ["牛奶"],
        },
        {
          displayName: "燕麥奶",
          normalizedName: "oat milk",
          identityLevel: "ingredient",
          portionMin: 250,
          portionMax: 250,
          unit: "ml",
          recognitionConfidence: 0.9,
          portionConfidence: 0.75,
          uncertaintyReasons: [],
          visibleIngredients: ["燕麥奶"],
          suspectedDuplicateMilk: true,
        },
      ],
      uncertaintyReasons: [],
      visibleEvidence: ["白飯", "牛奶", "燕麥奶"],
      estimatedInformation: ["估計份量"],
      unknownInformation: [],
    });

    await installMockBackend(context, jpeg);
    await context.route("**/api/analyze", (route) =>
      route.fulfill({ json: { mode: "live", analysis: interactiveAnalysis } })
    );
    await context.route("**/api/nutrition/resolve", (route) =>
      route.fulfill({
        json: {
          provider: "kcalcue-reference",
          matches: createEditableFoodItems(interactiveAnalysis.foods).map(
            (item) => item.nutritionMatch
          ),
        },
      })
    );

    await page.goto("/");
    await login(page);

    // Open AI analysis editor with rice + ambiguous milk + suspected duplicate milk.
    await page.getByRole("button", { name: /^AI 相片辨識/ }).click();
    await page
      .locator('input[type="file"]')
      .nth(1)
      .setInputFiles({
        name: "meal.jpg",
        mimeType: "image/jpeg",
        buffer: Buffer.from(jpeg),
      });
    await page.getByRole("button", { name: "開始分析", exact: true }).click();
    await expect(page.locator(".segment-control").first()).toBeVisible();

    // 1. Verify .segment-control button:focus-visible draws unclipped two-color inset ring.
    const firstFoodName = page
      .getByRole("combobox", { name: "食物名稱", exact: true })
      .first();
    await firstFoodName.focus();
    const regularPresetBtn = page
      .locator(".segment-control")
      .first()
      .getByRole("button", { name: "普通", exact: true });
    let focusedSegment = false;
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      if (
        await regularPresetBtn.evaluate((el) => document.activeElement === el)
      ) {
        focusedSegment = true;
        break;
      }
    }
    expect(focusedSegment).toBe(true);

    const segmentFocusStyles = await regularPresetBtn.evaluate((el) => {
      const style = getComputedStyle(el);
      const containerStyle = getComputedStyle(el.parentElement!);
      return {
        focusVisible: el.matches(":focus-visible"),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow,
        containerOverflow: containerStyle.overflow,
      };
    });
    expect(segmentFocusStyles).toEqual({
      focusVisible: true,
      outlineStyle: "solid",
      outlineWidth: "3px",
      outlineOffset: "-5px",
      outlineColor: "rgb(30, 27, 24)",
      boxShadow: "rgb(255, 210, 63) 0px 0px 0px 2px inset",
      containerOverflow: "hidden",
    });

    const screenshotDir = process.env.A11Y_SCREENSHOT_DIR;
    if (screenshotDir) {
      await regularPresetBtn.scrollIntoViewIfNeeded();
      await page.screenshot({
        path: `${screenshotDir}/a11y-segment-focus-${viewport.name}.png`,
      });
    }

    // 2. Manual calorie toggle: 自行填寫本餐卡路里 <-> 恢復參考估算.
    const openManualCalorieBtn = page.getByRole("button", {
      name: "自行填寫本餐卡路里",
      exact: true,
    });
    await openManualCalorieBtn.focus();
    await page.keyboard.press("Enter");
    const manualCalorieInput = page.getByRole("spinbutton", {
      name: "手動卡路里（整餐 kcal）",
      exact: true,
    });
    await expect(manualCalorieInput).toBeFocused();

    const restoreCalorieBtn = page.getByRole("button", {
      name: "恢復參考估算",
      exact: true,
    });
    await restoreCalorieBtn.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "自行填寫本餐卡路里", exact: true })
    ).toBeFocused();

    // 3. Milk chooser: select -> 重新選擇飲品種類 -> open -> first choice -> 取消 -> 重新選擇飲品種類.
    const oatMilkBtn = page.getByRole("button", {
      name: "燕麥奶",
      exact: true,
    });
    await oatMilkBtn.focus();
    await page.keyboard.press("Enter");
    const rechooseMilkBtn = page.getByRole("button", {
      name: "重新選擇飲品種類",
      exact: true,
    });
    await expect(rechooseMilkBtn).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "全脂牛奶", exact: true })
    ).toBeFocused();

    const cancelMilkBtn = page.getByRole("button", {
      name: "取消",
      exact: true,
    });
    await cancelMilkBtn.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "重新選擇飲品種類", exact: true })
    ).toBeFocused();

    // 4. Unconvertible unit restore -> focuses unit <select>.
    const firstUnitSelect = page.getByLabel("單位").first();
    await firstUnitSelect.selectOption("piece");
    const restoreUnitBtn = page.getByRole("button", {
      name: /切回「.*」還原份量/,
    });
    await restoreUnitBtn.focus();
    await page.keyboard.press("Enter");
    await expect(firstUnitSelect).toBeFocused();

    // 5. Suspected duplicate milk confirmation -> focuses that card's food name input.
    const suspectedMilkCard = page
      .locator(".food-card")
      .filter({
        has: page.getByRole("button", { name: "係另一份，計入", exact: true }),
      })
      .first();
    const suspectedMilkNameId = await suspectedMilkCard
      .getByRole("combobox", { name: "食物名稱", exact: true })
      .getAttribute("id");
    expect(suspectedMilkNameId).toBeTruthy();
    const confirmSeparateMilkBtn = suspectedMilkCard.getByRole("button", {
      name: "係另一份，計入",
      exact: true,
    });
    await confirmSeparateMilkBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(`#${suspectedMilkNameId}`)).toBeFocused();

    // 6. Food card deletion: middle -> next, last -> prev, only -> 新增食物.
    const deleteSecondBtn = page
      .locator(".food-card")
      .nth(1)
      .locator("button.icon-button.danger");
    await deleteSecondBtn.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("combobox", { name: "食物名稱", exact: true }).nth(1)
    ).toBeFocused();

    const deleteLastBtn = page
      .locator(".food-card")
      .nth(1)
      .locator("button.icon-button.danger");
    await deleteLastBtn.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("combobox", { name: "食物名稱", exact: true }).nth(0)
    ).toBeFocused();

    const deleteOnlyBtn = page
      .locator(".food-card")
      .nth(0)
      .locator("button.icon-button.danger");
    await deleteOnlyBtn.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "新增食物", exact: true })
    ).toBeFocused();

    // 7. 移除草稿圖片 on an unsaved draft remounts KcalCueApp (clearing its selected file) and focuses #meal-journal-note.
    await page.evaluate(() => {
      const editorRoot = document.querySelector(".editor-fields > *");
      if (editorRoot) {
        (editorRoot as HTMLElement & { __mountToken?: string }).__mountToken =
          "alive-draft";
      }
    });
    const removeDraftPhotoBtn = page.getByRole("button", {
      name: "移除草稿圖片",
      exact: true,
    });
    await removeDraftPhotoBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#meal-journal-note")).toBeFocused();
    const draftMountAlive = await page.evaluate(() => {
      const editorRoot = document.querySelector(".editor-fields > *") as
        (HTMLElement & { __mountToken?: string }) | null;
      return editorRoot?.__mountToken === "alive-draft";
    });
    expect(draftMountAlive).toBe(false);
    // With no foods left, the remounted editor is back on the photo picker.
    await expect(
      page.getByRole("heading", { name: "影相或者揀相", exact: true })
    ).toBeVisible();

    // 8. Save a meal with a saved photo, reopen it, and verify 移除已保存圖片 <-> 保留原附圖 stay in place.
    await page
      .getByRole("button", { name: "手動加入食物", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "食物名稱", exact: true })
      .fill("白飯");
    await page.getByRole("button", { name: "儲存餐點", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "今日飲食", exact: true })
    ).toBeVisible();

    await page.getByRole("button", { name: "查看／修正", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "附設餐點縮圖", exact: true })
    ).toBeVisible();
    await page.locator(".journal-actions input[type='file']").setInputFiles({
      name: "saved.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.from(jpeg),
    });
    await expect(
      page.getByRole("button", { name: "移除草稿圖片", exact: true })
    ).toBeVisible();
    await page.getByRole("button", { name: "儲存餐點", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "今日飲食", exact: true })
    ).toBeVisible();

    await page.getByRole("button", { name: "查看／修正", exact: true }).click();
    const removeSavedPhotoBtn = page.getByRole("button", {
      name: "移除已保存圖片",
      exact: true,
    });
    await expect(removeSavedPhotoBtn).toBeVisible();
    await page.evaluate(() => {
      const editorRoot = document.querySelector(".editor-fields > *");
      if (editorRoot) {
        (editorRoot as HTMLElement & { __mountToken?: string }).__mountToken =
          "alive-saved";
      }
    });

    await removeSavedPhotoBtn.focus();
    await page.keyboard.press("Enter");
    const keepSavedPhotoBtn = page.getByRole("button", {
      name: "保留原附圖",
      exact: true,
    });
    await expect(keepSavedPhotoBtn).toBeFocused();
    expect(
      await page.evaluate(() => {
        const editorRoot = document.querySelector(".editor-fields > *") as
          (HTMLElement & { __mountToken?: string }) | null;
        return editorRoot?.__mountToken === "alive-saved";
      })
    ).toBe(true);

    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "移除已保存圖片", exact: true })
    ).toBeFocused();
    expect(
      await page.evaluate(() => {
        const editorRoot = document.querySelector(".editor-fields > *") as
          (HTMLElement & { __mountToken?: string }) | null;
        return editorRoot?.__mountToken === "alive-saved";
      })
    ).toBe(true);
  });
}
