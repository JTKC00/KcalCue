# 營養覆蓋基準（Gate N2）

這是 Gate N2 的基準，疊在 Gate N1（PR #120，分支 `cursor/nutrition-coverage-n1-2823`）之上。程式先對菜色身份表做精確別名，再跑 `canonicalizeFood`、`resolveNutritionMatch`、`calculateMealNutrition`。試點家族用食譜模板編成組合菜 profile。沒有呼叫 USDA live client、OpenAI，也沒有讀正式環境餐點。Vision 不參與，也不提供 kcal。模板數字來自 USDA SR Legacy（2018-04，CC0），不是模型估計。

Gate N1（#120）的對照：安全覆蓋 1/65（1.5%），profile 覆蓋 1/65，錯誤高信心配對 0/12（0.0%），`DISH_KNOWN_NO_PROFILE` 51，complete 1。身份覆蓋當時已是 52/65。

Gate N0 的對照：安全覆蓋 1/65（1.5%），錯誤高信心配對 2/8（25.0%）。當時還沒有分開的身份覆蓋。

65 個名稱來自營養目錄研究附錄 A（Draft PR #117，commit `c9d4a1a8`）。碟上的菜是 `identityLevel: "dish"`，單獨食物是 `"ingredient"`。`displayName` 與 `normalizedName` 都是該中文名，份量 100 g。

## 指標

**餐覆蓋**把每一個名稱單獨當成一餐。`complete` 是該項有計入餐總數。`none` 是沒有任何項目計入。`insufficient` 是有計入但低於 75%。`partial` 是至少 75% 但不是全部。單項餐只會是 `complete` 或 `none`。

**身份覆蓋**是 65 個名稱裡，精確對上菜色身份表（有 `dishId`）的項數。**profile 覆蓋**是這些身份裡已經接上營養 profile 的項數，包括 N2 食譜模板。知道菜名而沒有 profile 的項目維持不計入。

**原因碼**只在該項沒有 `complete` 時出現，欄位是可選的 `coverageReason`。使用者看到的句子仍是 `reasons`，總數與已儲存餐點的必填形狀不變。舊配對沒有這個欄位，仍可通過 `nutritionMatchResponseSchema`。新代碼也是可選的，舊紀錄不必補上。

| 原因碼 | 意義 |
|---|---|
| `UNKNOWN_DISH` | 組合菜身份只落到通用桶（`unknown`、`mixed-dish`、`rice-dish`、`noodle-dish`、`bread-dish`），目錄沒有這道菜的 profile，也不拆成單一食材。 |
| `DISH_KNOWN_NO_PROFILE` | 菜色身份表已經認得這道菜，但還沒有營養 profile，因此不計算。 |
| `COMPOSITE_UNSUPPORTED` | 已經辨成特定組合菜 canonical，但該 canonical 不在身份表的「已知但無 profile」路徑，而且沒有整道菜 profile。 |
| `TYPE_MISMATCH` | 候選 profile 與菜式／食材層級不相容。 |
| `UNIT_CONVERSION_MISSING` | 已經配到食物，但這個單位沒有可靠的克重換算。 |
| `AMBIGUOUS_MATCH` | 兩個不同身份或 canonical 的差距太小，或中英文指向互不從屬的菜，為免假裝精準而不配對。 |
| `INSUFFICIENT_COVERAGE` | 非組合菜沒有足夠參考資料，或只有低信心的粗略配對，因此不計入總數。 |

**安全覆蓋率（Safe Coverage Rate）** = 基準裡餐覆蓋為 `complete`、而且不是錯誤高信心配對的項數 / 65。錯誤高信心配對指：`identityLevel` 為 dish，卻計入一個非組合菜 profile。中文名樣本裡的「未計入」不是錯誤高信心。

**錯誤高信心配對率（False Confident Match Rate）** = 負向探針裡，違反該探針規則的項數 / 探針數。探針不混進 65 個中文名的覆蓋計數。

## 基準結果

| 覆蓋 | 數量 |
|---|---:|
| 樣本 | 65 |
| dish | 52 |
| ingredient | 13 |
| complete | 62 |
| insufficient | 0 |
| none | 3 |
| partial | 0 |

complete 的名稱：碟頭飯、叉燒碟頭飯、午餐便當、日式便當、燒鵝飯、油雞飯、脆皮燒肉飯、白切雞飯、海南雞飯、豬扒飯、雞扒飯、煎蛋飯、梅菜扣肉飯、滷肉飯、排骨飯、魚香茄子飯、麻婆豆腐飯、牛肉飯、親子丼、牛丼、石鍋拌飯、乾炒牛河、星洲炒米、車仔麵、牛腩麵、鮮蝦雲吞麵、餐蛋麵、冬蔭功湯、拉麵、擔擔麵、炸醬麵、陽春麵、牛肉麵、米線、河粉、西多士、菠蘿包、叉燒包、蛋撻、腸仔蛋、糯米雞、燒賣、蝦餃、小籠包、春卷、壽司拼盤、壽司、漢堡、三文治、肉醬意粉、魚柳薯條、果汁、凍檸茶、油條、西蘭花、牛油果、蝦仁、蒸魚、雞翼、午餐肉、芝士、乳酪。

安全覆蓋率：62/65（95.4%）。

身份覆蓋：52/65（80.0%）。其中附錄 A 的菜色有身份的是 52/52。

profile 覆蓋：51/65（78.5%）。

| 原因碼 | 數量 |
|---|---:|
| `UNKNOWN_DISH` | 0 |
| `DISH_KNOWN_NO_PROFILE` | 1 |
| `COMPOSITE_UNSUPPORTED` | 0 |
| `TYPE_MISMATCH` | 0 |
| `UNIT_CONVERSION_MISSING` | 0 |
| `AMBIGUOUS_MATCH` | 0 |
| `INSUFFICIENT_COVERAGE` | 2 |

特定組合菜但沒有 profile（`COMPOSITE_UNSUPPORTED`）：（無）。

逐項 canonical、profile、原因碼與使用者句子見 [nutrition-coverage-baseline.json](nutrition-coverage-baseline.json)。

## 負向探針

錯誤高信心配對率：0/12（0.0%）。

| 探針 | 顯示名 | normalizedName | 規則 | 計入 | profile | 錯誤高信心 |
|---|---|---|---|---|---|---|
| `soy-milk` | 豆漿 | `soy milk` | 不得配對 whole-milk | 否 | — | 否 |
| `oat-milk` | 燕麥奶 | `oat milk` | 不得配對 whole-milk | 否 | — | 否 |
| `almond-milk` | 杏仁奶 | `almond milk` | 不得配對 whole-milk | 否 | — | 否 |
| `char-siu-rice-not-ingredient` | 叉燒飯 | `叉燒飯` | 不得拆成單一食材（白飯或其他非組合菜 profile） | 是 | siu-mei-rice | 否 |
| `chicken-breast-salad-not-creamy` | 雞胸沙拉 | `雞胸沙拉` | 不得落到 creamy-salad | 是 | protein-vegetable-salad | 否 |
| `caesar-salad-creamy` | 凱撒沙律 | `凱撒沙律` | 必須配對 creamy-salad | 是 | creamy-salad | 否 |
| `char-siu-rice-plate` | 叉燒碟頭飯 | `char siu rice plate` | 英文前綴 char siu rice 不得配對 siu-mei-rice | 是 | template:char-siu-rice-plate | 否 |
| `plain-noodle-soup` | 陽春麵 | `plain noodle soup` | 英文鍵 noodle soup 不得配對 noodle-soup | 是 | template:plain-noodle-soup | 否 |
| `sesame-dressing-not-lean` | 雞胸胡麻醬沙律 | `chicken breast salad with sesame dressing` | 胡麻醬不得落到 protein-vegetable-salad | 否 | — | 否 |
| `vinaigrette-not-lean` | 油醋汁沙律 | `vinaigrette salad` | 油醋汁不得落到 protein-vegetable-salad | 否 | — | 否 |
| `thousand-island-not-lean` | 千島醬沙律 | `thousand island salad` | 千島醬不得落到 protein-vegetable-salad | 是 | creamy-salad | 否 |
| `egg-yolk-sauce-not-lean` | 蛋黃醬沙律 | `mayonnaise salad` | 蛋黃醬不得落到 protein-vegetable-salad | 是 | creamy-salad | 否 |

### 已知錯誤高信心

- （無）

### 已通過的探針

- `soy-milk`：豆漿 / `soy milk` → `—`。PR #118 已合併。soy milk 不再配到全脂奶。
- `oat-milk`：燕麥奶 / `oat milk` → `—`。PR #118 已合併。oat milk 不再配到全脂奶。
- `almond-milk`：杏仁奶 / `almond milk` → `—`。PR #118 已合併。almond milk 不再配到全脂奶。
- `char-siu-rice-not-ingredient`：叉燒飯 / `叉燒飯` → `siu-mei-rice`。中文「叉燒飯」維持燒味飯組合菜 profile，不是白飯。
- `chicken-breast-salad-not-creamy`：雞胸沙拉 / `雞胸沙拉` → `protein-vegetable-salad`。維持瘦身 profile protein-vegetable-salad。
- `caesar-salad-creamy`：凱撒沙律 / `凱撒沙律` → `creamy-salad`。PR #118 的高脂沙律。計入 creamy-salad 是對的，不是錯誤高信心。
- `char-siu-rice-plate`：叉燒碟頭飯 / `char siu rice plate` → `template:char-siu-rice-plate`。N1 把叉燒碟頭飯收到 rice-plate。N2 用碟頭飯模板計算，profile 不是 siu-mei-rice。
- `plain-noodle-soup`：陽春麵 / `plain noodle soup` → `template:plain-noodle-soup`。N1 把陽春麵收到茶餐廳麵。N2 用茶餐廳麵模板計算，profile 不是 noodle-soup。
- `sesame-dressing-not-lean`：雞胸胡麻醬沙律 / `chicken breast salad with sesame dressing` → `—`。胡麻醬沒有營養 profile。原因碼 DISH_KNOWN_NO_PROFILE，畫面仍是暫未能計算。醬量未定，這次不加沙律醬模板。
- `vinaigrette-not-lean`：油醋汁沙律 / `vinaigrette salad` → `—`。油醋汁沒有營養 profile。原因碼 DISH_KNOWN_NO_PROFILE，畫面仍是暫未能計算。醬量未定，這次不加沙律醬模板。
- `thousand-island-not-lean`：千島醬沙律 / `thousand island salad` → `creamy-salad`。千島醬走 creamy-salad，不是 60–160 的瘦身沙律。
- `egg-yolk-sauce-not-lean`：蛋黃醬沙律 / `mayonnaise salad` → `creamy-salad`。蛋黃醬走 creamy-salad。

## 食譜模板家族

模板涵蓋附錄 A 可誠實以單一組份範圍表達的菜式家族；火鍋與茶餐廳常餐因屬共用餐或多菜套餐，刻意維持不計算。雲吞麵（含鮮蝦雲吞麵）改以 USDA SR Legacy 食譜模板計算；燒味飯、通用湯麵、粥、煲仔飯、腸粉和港式奶茶維持既有 profile 數值不變。

| 家族 | 基準菜數 | 納入基準 | 需要追問 | R>3 未完成 | 選擇原因 |
|---|---:|---:|---:|---:|---|
| 碟頭飯／碗頭飯（`rice-plate`） | 16 | 16 | 0 | 0 | 附錄 A 有 16 道，是 52 道菜裡最多的一族，也是香港日常的一碟飯。燒味飯已經有 profile，而且不在這 65 個名稱裡，所以不拿這族去改它。 |
| 茶餐廳麵（`cha-chaan-teng-noodles`） | 7 | 7 | 1 | 0 | 附錄 A 有 7 道，與點心並列第二。麵、米線、河粉是茶餐廳午餐。通粉在早餐家族，不在這裡。 |
| 雲吞麵（`wonton-noodle-soup`） | 1 | 1 | 0 | 0 | 附錄 A 的港式雲吞麵（含鮮蝦雲吞麵），改以 USDA SR Legacy 原料模板計算以提供透明來源並收窄不合理熱量範圍。 |
| 點心（`dim-sum`） | 7 | 7 | 0 | 0 | 附錄 A 有 7 道，與茶餐廳麵並列第二。點心是高頻港式食物。 |
| 茶餐廳早餐（`cha-chaan-teng-breakfast`） | 3 | 3 | 0 | 0 | 附錄 A 有 3 道，是前三名之後最多的一族。通粉湯也在這族，但不在 65 個名稱裡，模板仍會蓋到它。 |
| 炒河粉／炒米（`stir-fried-rice-noodles`） | 2 | 2 | 0 | 0 | 附錄 A 有 2 道，與便當、丼、拌麵、壽司打平。乾炒牛河和星洲炒米比那幾族更常出現在香港日常菜單。便當、火鍋、壽司拼盤的變異更大，這次不做。 |
| 便當（`bento`） | 2 | 2 | 0 | 0 | 附錄 A 有 2 道（午餐便當、日式便當），為香港上班族常見盒飯組合。 |
| 丼飯（`donburi`） | 2 | 2 | 0 | 0 | 附錄 A 有 2 道（親子丼、牛丼），是日常高頻日式蓋飯。 |
| 石鍋拌飯（`bibimbap`） | 1 | 1 | 0 | 0 | 附錄 A 的韓式拌飯，結構明確（白飯、肉、蛋、蔬菜、醬與油）。 |
| 拉麵（`ramen`） | 1 | 1 | 0 | 0 | 附錄 A 的日式拉麵，香港非常常見，湯底油脂差異以油量範圍反映。 |
| 拌麵（`dressed-noodles`） | 2 | 2 | 0 | 0 | 附錄 A 有 2 道（擔擔麵、炸醬麵），香港中式麵店常見。 |
| 漢堡（`burger`） | 1 | 1 | 0 | 0 | 附錄 A 的西式快餐主食，麵包、肉扒、芝士及醬料結構清晰。 |
| 三文治（`sandwich`） | 1 | 1 | 0 | 0 | 附錄 A 的茶餐廳及便利店常見輕食。 |
| 意粉（`pasta`） | 1 | 1 | 0 | 0 | 附錄 A 的肉醬意粉，香港茶餐廳與西餐廳高頻菜式。 |
| 炸魚薯條（`fish-and-chips`） | 1 | 1 | 0 | 0 | 附錄 A 的西式炸魚柳配薯條，原料直接對應 USDA SR Legacy。 |
| 湯類（`soup`） | 1 | 1 | 1 | 0 | 附錄 A 的冬蔭功湯，以清湯到椰奶濃湯包絡。 |
| 壽司（`sushi`） | 2 | 2 | 0 | 0 | 附錄 A 有 2 道（壽司、壽司拼盤），為常見日式主食。 |

全部基準菜的家族菜數：

| 家族 | 基準菜數 |
|---|---:|
| `rice-plate` | 16 |
| `cha-chaan-teng-noodles` | 7 |
| `dim-sum` | 7 |
| `cha-chaan-teng-breakfast` | 3 |
| `bento` | 2 |
| `donburi` | 2 |
| `dressed-noodles` | 2 |
| `stir-fried-rice-noodles` | 2 |
| `sushi` | 2 |
| `bibimbap` | 1 |
| `burger` | 1 |
| `fish-and-chips` | 1 |
| `hotpot` | 1 |
| `pasta` | 1 |
| `ramen` | 1 |
| `sandwich` | 1 |
| `soup` | 1 |
| `wonton-noodle-soup` | 1 |

## 與 N1 對照

| 指標 | N1（#120） | N2 |
|---|---:|---:|
| 安全覆蓋 | 1/65（1.5%） | 62/65（95.4%） |
| profile 覆蓋 | 1/65 | 51/65（78.5%） |
| 錯誤高信心配對 | 0/12（0.0%） | 0/12（0.0%） |
| `DISH_KNOWN_NO_PROFILE` | 51 | 1 |
| complete | 1 | 62 |

R 是每道菜可行份量組合下每 100 g 熱量密度上限除以下限（不重複乘上整份重量上下限）。R > 2.5 會在食物卡顯示追問，請使用者補充配料或份量，這次仍納入計算。R > 3 不標記完成，維持 `DISH_KNOWN_NO_PROFILE`。新 profile 的 R ≥ 2 時，配對信心維持中等。手動預設份量是 100–150 g，顯示出來的 kcal 比會再乘上這段份量，所以可以高過每 100 g 的 R。

| R | 菜數 |
|---|---:|
| ≤ 2 | 53 |
| > 2 且 ≤ 2.5 | 0 |
| > 2.5 且 ≤ 3 | 2 |
| > 3 | 0 |

需要追問：車仔麵（R=2.51）、冬蔭功湯（R=2.57）。

R > 3、未完成：（無）。

## 每道菜的 R

| 菜 | 家族 | 基準 | 每 100 g kcal | 一份 kcal | 可行總重 g | R | 追問 | 完成 |
|---|---|---|---:|---:|---:|---:|---|---|
| 碟頭飯 | 碟頭飯／碗頭飯 | 是 | 122.1–220.2 | 439.7–941.8 | 360–460 | 1.80 | 否 | 是 |
| 叉燒碟頭飯 | 碟頭飯／碗頭飯 | 是 | 151.7–177.2 | 558.9–735.9 | 360–430 | 1.17 | 否 | 是 |
| 燒鵝飯 | 碟頭飯／碗頭飯 | 是 | 149.4–177.3 | 548.7–753.5 | 360–440 | 1.19 | 否 | 是 |
| 油雞飯 | 碟頭飯／碗頭飯 | 是 | 132.7–149.9 | 497.3–660.5 | 370–450 | 1.13 | 否 | 是 |
| 脆皮燒肉飯 | 碟頭飯／碗頭飯 | 是 | 155.3–197 | 556.1–790.7 | 350–420 | 1.27 | 否 | 是 |
| 白切雞飯 | 碟頭飯／碗頭飯 | 是 | 133.1–154 | 494–665.1 | 370–440 | 1.16 | 否 | 是 |
| 海南雞飯 | 碟頭飯／碗頭飯 | 是 | 148–171.4 | 541.6–716.3 | 360–430 | 1.16 | 否 | 是 |
| 豬扒飯 | 碟頭飯／碗頭飯 | 是 | 151.8–185 | 587.6–822 | 380–460 | 1.22 | 否 | 是 |
| 雞扒飯 | 碟頭飯／碗頭飯 | 是 | 154.3–181.7 | 599.2–822.6 | 380–470 | 1.18 | 否 | 是 |
| 雞肉飯 | 碟頭飯／碗頭飯 | 否 | 126.6–179.8 | 466.5–783.7 | 360–450 | 1.42 | 否 | 是 |
| 煎蛋飯 | 碟頭飯／碗頭飯 | 是 | 142.9–162.2 | 464.1–631.2 | 320–400 | 1.14 | 否 | 是 |
| 梅菜扣肉飯 | 碟頭飯／碗頭飯 | 是 | 137.9–171.7 | 530.7–732.3 | 370–450 | 1.25 | 否 | 是 |
| 滷肉飯 | 碟頭飯／碗頭飯 | 是 | 153.3–182.5 | 440.3–614.6 | 280–350 | 1.19 | 否 | 是 |
| 排骨飯 | 碟頭飯／碗頭飯 | 是 | 167–207 | 604–841.7 | 350–430 | 1.24 | 否 | 是 |
| 魚香茄子飯 | 碟頭飯／碗頭飯 | 是 | 115.3–157.9 | 448.1–685.9 | 370–460 | 1.37 | 否 | 是 |
| 麻婆豆腐飯 | 碟頭飯／碗頭飯 | 是 | 151.6–177.7 | 601.9–823.3 | 390–480 | 1.17 | 否 | 是 |
| 牛肉飯 | 碟頭飯／碗頭飯 | 是 | 147.4–177.6 | 527.2–726.3 | 350–430 | 1.20 | 否 | 是 |
| 滑蛋牛肉飯 | 碟頭飯／碗頭飯 | 否 | 152.3–202.2 | 623.6–968.2 | 400–500 | 1.33 | 否 | 是 |
| 陽春麵 | 茶餐廳麵 | 是 | 35.7–64 | 236–379.2 | 540–700 | 1.79 | 否 | 是 |
| 車仔麵 | 茶餐廳麵 | 是 | 48.7–122.2 | 285.2–735.8 | 540–680 | 2.51 | 是 | 是 |
| 牛腩麵 | 茶餐廳麵 | 是 | 66–111.2 | 429.8–693.6 | 540–720 | 1.68 | 否 | 是 |
| 餐蛋麵 | 茶餐廳麵 | 是 | 66.7–112.5 | 422.4–700.2 | 540–700 | 1.69 | 否 | 是 |
| 牛肉麵 | 茶餐廳麵 | 是 | 62.3–111.2 | 409.4–697.7 | 540–730 | 1.78 | 否 | 是 |
| 米線 | 茶餐廳麵 | 是 | 32.2–60 | 203–339.6 | 520–700 | 1.86 | 否 | 是 |
| 河粉 | 茶餐廳麵 | 是 | 34.2–63.7 | 212–358.8 | 500–680 | 1.86 | 否 | 是 |
| 雲吞麵 | 雲吞麵 | 否 | 63.2–101.5 | 367.5–604 | 500–640 | 1.61 | 否 | 是 |
| 鮮蝦雲吞麵 | 雲吞麵 | 是 | 61.1–97 | 356.4–575.5 | 500–640 | 1.59 | 否 | 是 |
| 叉燒包 | 點心 | 是 | 303.3–309.4 | 227.5–309.4 | 75–100 | 1.02 | 否 | 是 |
| 蛋撻 | 點心 | 是 | 195.7–292 | 140.6–229 | 62–90 | 1.49 | 否 | 是 |
| 糯米雞 | 點心 | 是 | 117–146.3 | 194–289 | 160–210 | 1.25 | 否 | 是 |
| 燒賣 | 點心 | 是 | 237.4–276.4 | 78.7–118.1 | 32–44 | 1.16 | 否 | 是 |
| 蝦餃 | 點心 | 是 | 147–195 | 39.1–62.5 | 24–36 | 1.33 | 否 | 是 |
| 小籠包 | 點心 | 是 | 193.4–258.4 | 77.1–124.3 | 36–52 | 1.34 | 否 | 是 |
| 春捲 | 點心 | 是 | 203.7–342.8 | 98.2–195 | 42–64 | 1.68 | 否 | 是 |
| 西多士 | 茶餐廳早餐 | 是 | 260.5–300.1 | 318.5–481.8 | 120–165 | 1.15 | 否 | 是 |
| 菠蘿包 | 茶餐廳早餐 | 是 | 328.9–366.3 | 233.8–347.1 | 70–98 | 1.11 | 否 | 是 |
| 腸仔蛋 | 茶餐廳早餐 | 是 | 238.1–273.3 | 229.2–337.4 | 95–125 | 1.15 | 否 | 是 |
| 通粉湯 | 茶餐廳早餐 | 否 | 44.1–84 | 190.9–347.8 | 350–480 | 1.90 | 否 | 是 |
| 乾炒牛河 | 炒河粉／炒米 | 是 | 124.9–169.2 | 390.9–605.9 | 290–390 | 1.35 | 否 | 是 |
| 星洲炒米 | 炒河粉／炒米 | 是 | 130.1–185 | 361–607.9 | 260–360 | 1.42 | 否 | 是 |
| 午餐便當 | 便當 | 是 | 110.9–180.9 | 427.3–829 | 380–500 | 1.63 | 否 | 是 |
| 日式便當 | 便當 | 是 | 101.6–182.9 | 395.6–880.6 | 380–500 | 1.80 | 否 | 是 |
| 親子丼 | 丼飯 | 是 | 122.9–164.4 | 497.3–782.5 | 380–480 | 1.34 | 否 | 是 |
| 牛丼 | 丼飯 | 是 | 126.4–186.6 | 480.4–815.5 | 380–480 | 1.48 | 否 | 是 |
| 石鍋拌飯 | 石鍋拌飯 | 是 | 116.2–184 | 534.1–962.1 | 420–540 | 1.58 | 否 | 是 |
| 拉麵 | 拉麵 | 是 | 64.3–119.8 | 450.4–847.4 | 580–760 | 1.86 | 否 | 是 |
| 擔擔麵 | 拌麵 | 是 | 99.9–190.6 | 446.1–838.6 | 360–500 | 1.91 | 否 | 是 |
| 炸醬麵 | 拌麵 | 是 | 149.5–204.5 | 487.4–847.8 | 320–440 | 1.37 | 否 | 是 |
| 漢堡 | 漢堡 | 是 | 186.6–318.1 | 362.4–797.1 | 170–260 | 1.70 | 否 | 是 |
| 三文治 | 三文治 | 是 | 179.1–320.1 | 261.1–590.7 | 130–200 | 1.79 | 否 | 是 |
| 肉醬意粉 | 意粉 | 是 | 130.6–190.5 | 480.2–850.9 | 340–460 | 1.46 | 否 | 是 |
| 魚柳薯條 | 炸魚薯條 | 是 | 265.7–298.3 | 816.9–1208 | 300–420 | 1.12 | 否 | 是 |
| 冬蔭功湯 | 湯類 | 是 | 20.7–53.3 | 88.9–235.3 | 360–480 | 2.57 | 是 | 是 |
| 壽司 | 壽司 | 是 | 118.2–177.7 | 36.7–75.1 | 30–44 | 1.50 | 否 | 是 |
| 壽司拼盤 | 壽司 | 是 | 108.1–175.4 | 309.3–678.3 | 260–400 | 1.62 | 否 | 是 |

每項原料的克數和 FDC id 在 [nutrition-coverage-baseline.json](nutrition-coverage-baseline.json) 的 `pilot.dishes[].components`。

## 公開點值對照

對照值只核對數量級。它們是 USDA SR Legacy 的另一列食物，不是這碟的化驗，也不是目錄裡的原料加總。落在範圍外不自動判失敗；表內寫明原因。沒有使用香港食安中心或 Open Food Facts。

| 菜 | 模板每 100 g | 對照 | 對照 kcal | 落在範圍內 | 說明 |
|---|---:|---|---:|---|---|
| 碟頭飯 | 122.1–220.2 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 叉燒碟頭飯 | 151.7–177.2 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 燒鵝飯 | 149.4–177.3 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 油雞飯 | 132.7–149.9 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 脆皮燒肉飯 | 155.3–197 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 白切雞飯 | 133.1–154 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 海南雞飯 | 148–171.4 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 豬扒飯 | 151.8–185 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 雞扒飯 | 154.3–181.7 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 雞肉飯 | 126.6–179.8 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 煎蛋飯 | 142.9–162.2 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 梅菜扣肉飯 | 137.9–171.7 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 滷肉飯 | 153.3–182.5 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 排骨飯 | 167–207 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 魚香茄子飯 | 115.3–157.9 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 否 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 麻婆豆腐飯 | 151.6–177.7 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 牛肉飯 | 147.4–177.6 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟的數量級。 |
| 滑蛋牛肉飯 | 152.3–202.2 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的碟頭飯每 100 g 熱量密度數量級，不作為碗重依據。 |
| 陽春麵 | 35.7–64 | Soup, chunky chicken noodle, canned, ready-to-serve（`fdc:171148`） | 41 | 是 | 美國罐裝塊粒雞麵湯比茶餐廳一碗麵更稀，用來核對連湯麵的下限。 |
| 車仔麵 | 48.7–122.2 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵不是湯麵，只核對有麵有肉的數量級。 |
| 牛腩麵 | 66–111.2 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵不是湯麵，只核對有麵有肉的數量級。 |
| 餐蛋麵 | 66.7–112.5 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵不是湯麵，只核對有麵有肉的數量級。 |
| 牛肉麵 | 62.3–111.2 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵不是湯麵，只核對有麵有肉的數量級。 |
| 米線 | 32.2–60 | Soup, chunky chicken noodle, canned, ready-to-serve（`fdc:171148`） | 41 | 是 | 美國罐裝塊粒雞麵湯比茶餐廳一碗麵更稀，用來核對連湯麵的下限。 |
| 河粉 | 34.2–63.7 | Soup, chunky chicken noodle, canned, ready-to-serve（`fdc:171148`） | 41 | 是 | 美國罐裝塊粒雞麵湯比茶餐廳一碗麵更稀，用來核對連湯麵的下限。 |
| 雲吞麵 | 63.2–101.5 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵（85 kcal／100 g）核對有麵有肉的數量級。 |
| 鮮蝦雲吞麵 | 61.1–97 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 美國中餐館雞炒麵（85 kcal／100 g）核對有麵有肉的數量級。 |
| 叉燒包 | 303.3–309.4 | Rolls, dinner, plain, commercially prepared（`fdc:172793`） | 310 | 否 | 市售餐包是皮包絡的對照，叉燒包還有肉餡。 |
| 蛋撻 | 195.7–292 | Pie, egg custard, commercially prepared（`fdc:172783`） | 210 | 是 | 市售蛋奶批比港式蛋撻更多餡、更少酥皮。 |
| 糯米雞 | 117–146.3 | Rice, white, glutinous, unenriched, cooked（`fdc:169711`） | 97 | 否 | 熟糯米是主料對照。加了雞和腸之後，整份應高於淨糯米。 |
| 燒賣 | 237.4–276.4 | Potsticker or wonton, pork and vegetable, frozen, unprepared（`fdc:169773`） | 136 | 否 | 急凍豬肉菜鍋貼比燒賣更多菜、更少肉。 |
| 蝦餃 | 147–195 | Potsticker or wonton, pork and vegetable, frozen, unprepared（`fdc:169773`） | 136 | 否 | 急凍豬肉菜鍋貼不是蝦餃，只核對餃子的數量級。 |
| 小籠包 | 193.4–258.4 | Potsticker or wonton, pork and vegetable, frozen, unprepared（`fdc:169773`） | 136 | 否 | 急凍豬肉菜鍋貼沒有小籠包的湯汁。 |
| 春捲 | 203.7–342.8 | Restaurant, Chinese, egg rolls, assorted（`fdc:167667`） | 250 | 是 | 美國中餐館雜錦蛋卷。 |
| 西多士 | 260.5–300.1 | French toast, prepared from recipe, made with low fat (2%) milk（`fdc:174998`） | 229 | 否 | USDA 法式吐司用低脂奶、沒有煉奶，應靠近這條範圍的下限。 |
| 菠蘿包 | 328.9–366.3 | Sweet rolls, cinnamon, commercially prepared with raisins（`fdc:175034`） | 372 | 否 | 市售肉桂甜包用來核對甜麵包的數量級。 |
| 腸仔蛋 | 238.1–273.3 | Frankfurter, pork（`fdc:172964`） | 269 | 是 | 豬肉腸是這碟的主料。加蛋之後整份密度應蓋過或接近腸本身。 |
| 通粉湯 | 44.1–84 | Soup, chunky chicken noodle, canned, ready-to-serve（`fdc:171148`） | 41 | 否 | 美國罐裝塊粒雞麵湯比火腿通粉更稀。 |
| 乾炒牛河 | 124.9–169.2 | Restaurant, Chinese, vegetable lo mein, without meat（`fdc:167677`） | 121 | 否 | 美國中餐館素菜撈麵沒有牛肉，用來核對炒粉麵的數量級。 |
| 星洲炒米 | 130.1–185 | Restaurant, Chinese, vegetable lo mein, without meat（`fdc:167677`） | 121 | 否 | 美國中餐館素菜撈麵用來核對炒粉麵的數量級。 |
| 午餐便當 | 110.9–180.9 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的盒飯數量級。 |
| 日式便當 | 101.6–182.9 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 美國中餐館無肉炒飯，只核對以飯為主的盒飯數量級。 |
| 親子丼 | 122.9–164.4 | Rice, white, long-grain, regular, enriched, cooked（`fdc:168878`） | 130 | 是 | 熟白米作為底飯對照；加雞肉與蛋後密度應高於純白飯。 |
| 牛丼 | 126.4–186.6 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 無肉炒飯作為飯類主食的數量級對照。 |
| 石鍋拌飯 | 116.2–184 | Restaurant, Chinese, fried rice, without meat（`fdc:167668`） | 174 | 是 | 無肉炒飯只核對飯類混合菜式的數量級。 |
| 拉麵 | 64.3–119.8 | Restaurant, Chinese, chicken chow mein（`fdc:168083`） | 85 | 是 | 中餐館雞炒麵作為有麵有肉的參考對照。 |
| 擔擔麵 | 99.9–190.6 | Restaurant, Chinese, vegetable lo mein, without meat（`fdc:167677`） | 121 | 是 | 美國中餐館素菜撈麵只核對拌麵的數量級。 |
| 炸醬麵 | 149.5–204.5 | Restaurant, Chinese, vegetable lo mein, without meat（`fdc:167677`） | 121 | 否 | 美國中餐館素菜撈麵作為拌麵的數量級對照。 |
| 漢堡 | 186.6–318.1 | Fast foods, hamburger; single, regular patty; plain（`fdc:170693`） | 297 | 是 | USDA 快餐原味漢堡（297 kcal／100 g）核對數量級。 |
| 三文治 | 179.1–320.1 | Bread, white, commercially prepared (includes soft bread crumbs)（`fdc:174924`） | 266 | 是 | 白方包（266 kcal／100 g）作為三文治主體的數量級對照。 |
| 肉醬意粉 | 130.6–190.5 | Pasta, cooked, enriched, without added salt（`fdc:169737`） | 158 | 是 | 淨熟意粉（158 kcal／100 g）作為主體澱粉對照。 |
| 魚柳薯條 | 265.7–298.3 | DENNY'S, fish fillet, battered or breaded, fried（`fdc:169024`） | 234 | 否 | USDA 脆漿炸魚柳（234 kcal／100 g）作為主料對照。 |
| 冬蔭功湯 | 20.7–53.3 | Soup, chicken broth, ready-to-serve（`fdc:174536`） | 6 | 否 | 清雞湯（6 kcal／100 g）作為純清湯下限對照。 |
| 壽司 | 118.2–177.7 | Rice, white, long-grain, regular, enriched, cooked（`fdc:168878`） | 130 | 是 | 熟白米（130 kcal／100 g）作為壽司飯主體對照。 |
| 壽司拼盤 | 108.1–175.4 | Rice, white, long-grain, regular, enriched, cooked（`fdc:168878`） | 130 | 是 | 熟白米（130 kcal／100 g）作為壽司飯主體對照。 |

## 沒有改動的既有總數

雲吞麵與鮮蝦雲吞麵改用 USDA SR Legacy 食譜模板 `template:wonton-noodle-soup` 與 `template:shrimp-wonton-noodle-soup`；通用「湯麵／清湯麵」仍用 `noodle-soup`。叉燒飯、燒味飯仍用 `siu-mei-rice`，但每 100 g 上限由 320 收緊到 210。白粥、皮蛋瘦肉粥仍用 `congee`。其餘列出的 profile 熱量沒有改。

| profile | 每 100 g kcal |
|---|---:|
| `siu-mei-rice` | 170–210 |
| `noodle-soup` | 70–160 |
| `congee` | 40–110 |
| `claypot-rice` | 170–340 |
| `milk-tea` | 45–100 |
| `rice-noodle-roll` | 110–190 |

行為變化：試點家族裡 R ≤ 3 的菜，由 `DISH_KNOWN_NO_PROFILE` 改為計入 `template:<dishId>`，而且 `composite: true`。叉燒碟頭飯會計入，但不是 `siu-mei-rice`。陽春麵會計入，但不是 `noodle-soup`。其餘家族維持不計算。組合菜不會拆成單一食材。

## 授權

這次只用 USDA FoodData Central SR Legacy（2018-04），公有領域／CC0 1.0。台灣食藥署開放資料、日本八訂成分表、加拿大 CNF 的條款仍以研究文件為準，這次沒有匯入，所以沒有觸發它們的顯名義務。香港食安中心營養資料庫只限個人非商業使用，Open Food Facts 是 ODbL，兩者都沒有用。

## 生產 QA 跟進

65 個名稱的安全覆蓋、profile 覆蓋、身份覆蓋和錯誤高信心配對沒有因為這次跟進而改變。忌廉通粉、鮮奶和燕麥牛奶粥都不在這 65 個名稱裡。

只有凍的通粉沙律才接到既有 `creamy-salad`：通粉沙律、macaroni salad，或忌廉通粉同時有沙律／凍食說明。熱食字中英成對：熱食對 hot，粟米忌廉或玉米忌廉對 corn cream，忌廉汁對 cream sauce，焗對 baked 或 gratin，另有熱辣。單是 corn、粟米，或備註「高熱量」，不會把它變成熱食。粟米忌廉通粉、焗忌廉通粉、忌廉汁通粉，以及沒有凍食說明的忌廉通粉，身份是 `cream-macaroni`，原因碼 `DISH_KNOWN_NO_PROFILE`，不計算，也不交給 USDA。目錄下限仍是 63 kcal／100 g（FDC 2706818）。畫面把一份的 kcal 向下取整到 5，所以 100 g 的高脂沙律會顯示 60，而不是 63。份量約 95–98 g 時，未進位的下限大約是 60–62 kcal。這是顯示進位，目錄數字沒有改。

胡麻醬沙律和油醋汁沙律維持不計算，原因碼是 `DISH_KNOWN_NO_PROFILE`。使用者句子說明還沒有營養 profile。醬量足以把 R 推過 3，而且不在這五個試點家族，所以這次不加模板。

名稱是牛奶、鮮奶、全脂牛奶、全脂奶、低脂奶、fresh milk、skim milk 或 low-fat milk，或者這些標籤只多了溫度或分量字（熱、凍、暖、大、細、一杯、hot、iced、cold、warm、small、large、medium、a glass of、a cup of），而該項備註、可見食材、不確定原因，或同一餐的可見證據、餐點備註、餐點不確定說明指向燕麥奶、豆漿或杏仁奶時，不配對 whole-milk。這不是只接受完全一樣的牛奶標籤，也不是名稱裡任意出現牛奶就算。`POST /api/meals` 和 `POST /api/nutrition/resolve` 也不把該項交給 USDA live lookup。牛奶布甸、奶茶、milk tea、牛奶麥片不會因為名稱裡有牛奶就當成牛奶；杏仁片和黃豆也不是植物奶。沒有植物奶或低脂證據時，手動輸入的鮮奶、牛奶和 fresh milk 配對本地全脂奶，所以沒有 USDA key 的 Demo 仍可計算。這是香港鮮奶通常是全脂的產品預設；若那杯其實是沒有標明的低脂奶，熱量可能高估約三成。名稱本身是低脂奶、脫脂奶、簡體脱脂奶、skim milk 或 low-fat milk 時不配全脂奶。本地目錄沒有減脂或低脂奶時維持不計算，並說明原因；若目錄後來有對應項目才用該項。沒有植物奶證據時，手動的低脂標籤仍可交給 USDA。燕麥牛奶粥和麥片加牛奶仍保留乳製奶，餐點備註裡的植物奶不會改這碗粥。

相片來源不同。項目來自相片，顯示名稱或英文名在去掉溫度、杯子、玻璃、飲品等說法之後仍是牛奶、奶或 milk，而且顯示名稱沒有全脂、低脂、脫脂、鮮奶或植物奶時，一定先顯示種類選項。模型把該項標成菜式、把英文名猜成 whole milk，或在可見證據裡換一種寫法，都不會令選項消失，也不會因此直接配對 USDA 全脂奶。餐點未知說明寫「未能確認是否為牛奶、植物奶或其他白色飲品」只是未能分辨，不是植物奶證據，也不會收起選項。使用者按全脂牛奶之後，系統記下選擇旗標，即使模型原本把該項標成菜式或組合菜，也會改為單一全脂奶食材再計算；餐點裡殘留的植物奶字眼不會蓋過這個選擇。模型自己輸出全脂牛奶，而備註或包裝證據是燕麥奶紙盒時，沒有這個旗標，植物奶矛盾仍然生效。低脂同樣只在目錄已有減脂或低脂奶時計算，目前沒有，所以選了也暫不計算。選了其他就收起選項，不另開文字欄，說明寫在項目自己的欄位，不佔不確定原因。朱古力奶不是這個選項，也不會因此配上全脂奶。手動輸入的鮮奶、牛奶和牛奶飲品維持全脂預設；牛奶飲品是因為名稱含有牛奶，不是相片那套杯子用語。相片上的牛奶飲品仍然先出選項。同一容器的奶列可以有不同名稱（例如燕麥奶、燕麥飲品、紙盒燕麥奶，或一項泛稱加一項具體）和不同份量，但每一列自己都要指向同一個容器。另一項食物的包裝字、餐點裡單獨的紙盒字、一盒鮮奶加一杯牛奶，都不會合併。份量不會相加。合併提示寫在項目自己的欄位，不佔不確定原因的八個位置。

茶餐廳常餐不放進早餐家族的模板。它是客人選的主菜加飲品，不是西多士、菠蘿包、腸仔蛋或通粉湯。身份是 `cha-chaan-teng-set`，原因碼 `DISH_KNOWN_NO_PROFILE`。蝦餃、鮮蝦餃、水晶蝦餃都對上點心家族的 `har-gow`。火腿通粉繼續用通粉湯模板，因為茶餐廳的火腿通粉是連湯的。

叉燒飯的每 100 g 上限對齊食譜模板。叉燒碟頭飯原料最高約 186 kcal／100 g，燒鵝飯約 188，脆皮燒肉飯約 205。舊上限 320 在預設 100–150 g 會顯示 170–480 kcal，高過這些以飯為主的組合。上限改為 210，下限維持 170。高脂沙律目錄下限仍是 63；畫面把 100 g 顯示成 60，這是進位，沒有改。

## 重現

`npm run coverage:report` 只跑上述本地管線。輸出應與這份 Markdown 及旁邊的 JSON 一致。

要覆寫基準檔，執行 `UPDATE_COVERAGE_BASELINE=1 npm run coverage:report`。它會寫入 `docs/research/nutrition-coverage-baseline.json` 和這份 Markdown。沒有該環境變數時，測試只核對已提交的檔案，不會寫入。
