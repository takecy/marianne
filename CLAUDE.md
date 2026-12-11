# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## プロジェクト概要

**Marianne** は完全オフラインで動作する Skitch 風の画像注釈デスクトップアプリ（MVP）。画像に対して矩形 / 矢印 / テキスト / モザイクのアノテーションを付与し、クロップで不要な領域を切り落とし、PNG としてファイル保存またはクリップボードへコピーする。外部ネットワーク通信は一切行わない。

技術スタック: **Tauri v2（Rust シェル）+ React 19 + TypeScript + Vite + react-konva + Zustand**。Tauri バックエンドは意図的に最小限（`src-tauri/src/lib.rs` の `take_pending_open_paths` / `confirm_quit` / `renderer_ready` / `pick_and_open_image` の 4 コマンドのみ。いずれも OS 統合用のグルーコード）で、機能開発はほぼ `src/` 内で完結する。

## よく使うコマンド

基本コマンドは @README_ja.md を参照（英語版は @README.md）。CLAUDE 固有の注意点のみ:

- フォーマッタは **oxfmt**（Oxc 製、Prettier 互換）。設定は `.oxfmtrc.json`、`pnpm fmt` / `pnpm fmt:check` で実行する
- 単一テスト実行: `pnpm test:run src/store/canvasStore.test.ts` / `pnpm test:run -t "undo"`
- パスエイリアス `@/*` → `./src/*` は `tsconfig.json` / `vite.config.ts` / `vitest.config.ts` の 3 箇所で設定。変更時は全て同期させる。
- ローカルインストール: `pnpm install:local`（macOS 専用。`scripts/install-local.sh` が `pnpm tauri build` 実行後、`/Applications/Marianne.app` にコピー。コード署名なしのため初回起動で Gatekeeper 警告 — 右クリック「開く」または `xattr -dr com.apple.quarantine` で回避。詳細は README）

## アーキテクチャ

### 座標系の不変条件（最初に読むこと）

**`Shape`（`src/types/shape.ts`）および `canvasStore` に保存されるシェイプ座標は、すべて画像の自然ピクセル空間（natural pixel space）である。** `(0, 0)` が画像の左上、最大値は `naturalWidth / naturalHeight`。screen 座標との変換は描画境界でのみ行い、`src/lib/imageFit.ts` のヘルパーを使う:

- `fitContain(image, container)` → 画像をレターボックス配置した時の表示矩形（screen px の `FitRect`）
- `imageToScreen` / `screenToImage` — 双方向変換
- `imageToScreenScale` — ストローク幅・フォントサイズ・モザイクピクセルサイズ向けの `scaleX` / `scaleY` を個別に返す
- `clampToImage` — ポインタ由来の座標を画像内にクランプ

新しいシェイプ型やポインタ操作を追加する際、screen 座標を絶対に永続化しないこと。マウスハンドラや `onTransformEnd` の入口で変換し、natural 座標を保存する。`SelectableShape.tsx` と `CanvasArea.tsx` がそのパターンの実例。各 transform 終了後に `node.scaleX(1); node.scaleY(1)` でリセットしている理由は、Konva の一時的な scale が次のレンダーへリークしないようにするため。

### 状態管理: Zustand + identity-preserving な履歴

`src/store/canvasStore.ts` がシェイプ・選択・undo/redo・アプリ内シェイプクリップボードの単一の真実ソース:

- `shapes`, `past: Shape[][]`, `future: Shape[][]`, `selectedShapeId`, `clipboardShape: Shape | null`
- すべての変更は `withHistory(state, nextShapes)` を経由する。挙動:
  1. `nextShapes === state.shapes`（参照等価）なら旧 state をそのまま返す。`patchByType` はマッチが無い時に元配列を再利用するので、ヒットしない `updateXxx()` 呼び出しが履歴を汚すのを防ぐ。
  2. 旧 `shapes` を `past` に push し、`HISTORY_LIMIT = 50` でキャップ、`future` をクリア。
- `undo` / `redo` は `selectedShapeId` をクリアする（しないと Transformer が古いノードに掴みかかるため）。
- `App.tsx` は新しい画像を読み込む際に `clearShapes()` を呼び、前の画像のアノテーションが残らないようにしている（`clearShapes()` は `past` / `future` も同時にクリアするため、画像切替後は前画像のシェイプを undo で復元できない）。

新しいシェイプ種別を追加するときは、`patchByType(shapes, id, "<type>", patch)` を呼ぶ型付き `updateXxx` アクションを追加する。型 discriminator が `shape.type` でフィルタするので、型を跨いだパッチは黙って破棄される。

#### 未保存判定 (`savedShapes` / `selectHasUnsavedShapes`)

終了時の警告は「最後に PNG **ファイル保存**した時点から変化したか」で決まる。`savedShapes: Shape[] | null` がその時点の `shapes` **配列参照**を保持し、`selectHasUnsavedShapes` が `shapes.length > 0 && shapes !== savedShapes` を返す。壊しやすい前提が 3 つある:

1. **参照比較で成立するのは上記の identity-preserving な履歴のおかげ**。`withHistory` は no-op で配列を再確保せず、`undo` / `redo` は `past` / `future` に積まれた配列参照そのものを復元するので、保存時点まで undo で戻ると `===` が再び成立して clean に戻る。ディープ比較や revision counter を持ち込まないこと。
2. **`markShapesSaved(snapshot)` は引数でスナップショットを受け取る**。保存ダイアログ表示中もキャンバスは編集可能なので、書き込み完了後に store から `shapes` を読み直すと、PNG に入らなかったシェイプまで保存済みになる。`App.tsx` の `handleExportToFile` は export 開始時の参照を `exported` に固定して渡している。`saveLastSaveDirectory` より **前** に呼ぶこと（`dirname` の失敗でファイル済みの事実を落とさないため）。
3. **未確定テキストは `shapes` に現れない**。テキストオーバーレイに打ち込み中の文字は `TextInputOverlay` のローカル state にあるため、`savedShapes` ベースの判定だけでは「保存 → 入力中 → Cmd+Q」で無警告終了する。`CanvasArea` の `onPendingTextChange`（**`useLayoutEffect` で通知。passive `useEffect` は IPC 競合窓を作る**）を `App.tsx` で OR しているのが対策で、`CanvasArea.test.tsx` の構造テストが配置を守る。

クリップボードコピー (`Cmd+Shift+C`) は保存に数えない（貼り付け先が未確定のため）。クロップ / 画像差し替え時は `resetShapes` / `clearShapes` が `savedShapes` を `null` に戻す。

### 描画ジェスチャーのステートマシン

`src/lib/drawingGesture.ts` は純粋モジュール（React 非依存・Konva 非依存）。`CanvasArea.handleMouseDown/Move/Up` の流れ:

1. `startDraft(tool, color, point)` → `DraftShape`
2. mousemove ごとに `moveDraft(draft, point)`
3. `finalizeDraft(draft)` → `Shape | null`（`MIN_*` 閾値未満なら `null` を返す）

`DraftShape` はドラッグ中に `width / height` が負になることを許容する。`finalizeDraft` 内で `Math.min` + `Math.abs` を使い、正の extent を持つシェイプに正規化する。このモジュールは独自の単体テストを持っており、React を import してはいけない。

### Rect の stroke width プリセット

`src/types/tool.ts` の `STROKE_WIDTH_PRESETS` で 4 段階を定義: `thin = 6` / `medium = 12` / `thick = 18` / `extraThick = 28`。`RectShape.strokeWidth` は **optional** で、未指定時は `"thick"` (=18) にフォールバックする。これは新フィールド導入前に保存・テスト fixture 化された矩形を `SHAPE_STROKE_WIDTH = 18` 時代と視覚的に完全一致させるための後方互換規約。新規 RectShape を作るコード (`startDraft` / クローン / ペースト) では明示的に値を入れること。

`strokeWidthValue(name)` が返す数値は **natural ピクセル** である。他のシェイプ寸法とまったく同じ扱いで、export 側 (`exportImage.ts`) は画像の自然サイズで Stage を構築するのでそのまま渡すが、**画面描画時は描画境界でscreen へ変換する**。`imageFit.ts` の `strokeWidthToScreen(natural, fit, imageSize)` を使うこと(`SelectableShape.tsx` の rect 分岐と `CanvasArea.renderDraft` の 2 箇所が呼び出し元)。text の `fontScale`、arrow の `arrowScale`、`MosaicNode` の `pixelSize` と同じパターン。

変換を落とすと **キャンバス上の線が保存 PNG より `1 / ratio` 倍太くなる** (issue #117)。3840px 幅の画像を1280px のキャンバスに表示すると画面の線が保存結果の 3 倍太く見えた。`fitContain` は `ratio` を 1 に上限クランプする (拡大しない設計) ので `imgScaleX ≤ 1` が常に成立し、この乗算で線が太くなることは原理的に起こり得ない。`exportImage.test.ts` の「keeps the canvas outline at the same image-relative weight as theexport」が on-canvas と export の線幅比が表示倍率に一致することを検証しており、変換を外すと落ちる。

### モザイクの描画 & エクスポートパイプライン

モザイクはパイプラインで最も繊細な部分:

- 画面表示 (`MosaicNode.tsx`): natural ピクセル矩形を `crop` として持つ `Konva.Image` に `filters: [Pixelate]` を適用し、`pixelSize = MOSAIC_NATURAL_PIXEL_SIZE * min(imgScaleX, imgScaleY)` を設定。`useEffect` 内で `cache()` を呼ぶが、その deps にはキャッシュキャンバスに影響する全 prop を含めること。1 つでも漏らすとピクセル化が古いまま固まる。**この漏れは lint では検出されない**（effect 本体が `innerRef` しか参照しないため。後述の Linter 節を参照）。`cache()` は pixelRatio 未指定（= `Konva.pixelRatio` = DPR）だが、**konva 10.6.0 以降は Pixelate の `pixelSize` がノード座標（論理 px）で解釈されキャッシュの pixelRatio に依存しない**ため、Retina でも画面のブロックは PNG 出力と同じ画像相対サイズになる（10.5.0 以前は画面だけ 1/DPR の細かさだった）。
- エクスポート (`src/lib/exportImage.ts`): 画像の自然サイズで _新しい_ オフスクリーン `Konva.Stage` を構築し、モザイクノードに `MOSAIC_EXPORT_FLAG` のタグを付け、`stage.toCanvas({ pixelRatio: 1 })` の **前に** `.cache({ pixelRatio: 1 })` を呼ぶ。`toCanvas` 側の `pixelRatio: 1` は PNG を画像の自然サイズに固定するためのもので、既定値に頼らず明示し続ける。`cache` 側の `pixelRatio: 1` は、自然サイズのキャッシュキャンバスが Retina (DPR=2) で 4 倍のピクセル数で確保され、縮小して書き出されるのを防ぐために残している。konva 10.5.0 以前は `pixelSize` がキャッシュキャンバスの backing pixel 単位だったため、これを外すと PNG 上のブロックが小さくなったが、10.6.0 以降はブロックサイズの根拠ではない。

`MOSAIC_NATURAL_PIXEL_SIZE = 24`（`MosaicNode.tsx` で定義）は natural 画像座標でのブロックサイズ。画面側ノードもエクスポートパイプラインもこの同じ定数を import する。値を変えると過去にエクスポート / 表示済みのモザイクの粗さが変わるので、UX 上の判断として固定運用する。

### クロップ — 画像差し替えとシェイプ平行移動の原子性

クロップは「画像 element の差し替え」「全シェイプの `(-cropX, -cropY)` 平行移動」「履歴の完全リセット」の 3 つを同時に行う、座標系の不変条件を最も激しく揺さぶる操作:

- 純粋ヘルパーは `src/lib/cropImage.ts` に集約 (`cropLoadedImage` / `transformShapesForCrop` / `liangBarskyClip` / `defaultCropRect`)。Konva / React 非依存で単体テスト (`cropImage.test.ts`) が回帰を保護する。
- `App.tsx` の `handleCropImage(rect)` は `cropLoadedImage` → `transformShapesForCrop(shapes, rect)` → `resetShapes(newShapes)` → `setImage(newImage)` → `setActiveTool("select")` の順で実行する。**この順序を変えない**: `resetShapes` で履歴を消す前に `setImage` を呼ぶと、新画像 + 旧 shapes が一瞬描画されてフリッカーする。
- `resetShapes` (新規 store action、引数あり) は `clearShapes()` + `addShapes()` の置き換えとして導入した。`addShapes` は `withHistory` 経由で past に `[]` が積まれてしまうため、クロップ後の純粋な履歴リセット要件を満たせない。両者の使い分けはコメントで明示済み。
- モザイクの `crop` 数式 (`exportImage.ts:92-97` / `MosaicNode.tsx`) は「画像 element の natural pixel space」を直接参照する設計のため、画像差し替えとシェイプ平行移動が同時に起きれば自動的に新画像内の正しいピクセル領域を指す。**この性質に依存しているコードを書き換える際は、双方の同期更新を必ず維持すること**。
- arrow は **Liang-Barsky 線分クリッピング** が必須。両端点を独立にクランプする単純実装は、矩形を通らない矢印でも矩形辺上に偽の矢印を生成する致命的バグになる。`transformShapesForCrop` の test (`cropImage.test.ts` の「DELETES an arrow that misses the crop rectangle entirely」) が回帰を検出する。
- クロップ後は履歴がリセットされるため undo で元画像に戻れない仕様 (Issue #58 で合意済み)。これを undo-able にする要望が来た場合は `image` 自体を `canvasStore` の履歴に含める大改修が必要。

### クリップボードへのエクスポート — 同期的な Promise ハンドオフ

`App.tsx` の `handleExportToClipboard` は **`async` ではなく**、blob を **`await` しない**:

```ts
const blobPromise = exportToBlob(image, shapes);
copyImageToClipboard(blobPromise); // Promise<Blob> をそのまま ClipboardItem へ渡す
```

`copyImageToClipboard`（`src/lib/exportImage.ts`）は `Promise<Blob>` を直接 `new ClipboardItem({ "image/png": blobPromise })` に渡す。WebKit / WKWebView では `navigator.clipboard.write` をユーザージェスチャーハンドラ内で同期的に開始する必要があり、先に `await` すると transient user activation トークンを失って Tauri webview 上でクリップボード書き込みが無言で失敗する。これを `async/await` にリファクタしないこと。

**三重登録 (menu / toolbar / JS keydown) と source-aware de-dupe**: `Cmd+Shift+C` は File → Copy to Clipboard menu accelerator / toolbar Copy button / `CanvasArea.tsx` の keydown handler の 3 経路で発火する。`App.tsx` の共有層で `guardedCopyToClipboard(source: "menu" | "keydown" | "toolbar")` + `lastFiredRef` / `shouldSuppress({ record })` の de-dupe を持っており、menu 経路は `record=false` (best-effort)、keydown/toolbar は `record=true` (信頼経路)。menu が WKWebView transient user activation を失って失敗した場合でも、続く keydown / toolbar が rescue できる設計。`Cmd+Z` / `Cmd+Shift+Z` も同じ共有層 (`guardedUndo` / `guardedRedo`) で 100ms 同一 id de-dupe が効くため、menu と keydown が二重発火しても 1 段ずつしか undo/redo されない。実装位置は `App.tsx` の `useMenuAction` 呼び出し直前のブロック。

**実機検証結果 (issue #28 `[E]`、PR #82)** — 設計の前提と実機挙動の乖離を確定:

1. **menu route の clipboard write は best-effort ではなく完全動作**: ケース 2 (File → Copy to Clipboard を mouse click) を 6/6 trials で paste 成功。`navigator.userActivation.isActive === true` を `MenuEvent → emit → listen` ラウンドトリップ後でも保持。難所 3 で懸念した「emit/listen で transient user activation を失う」は **不成立**
2. **`Cmd+Shift+C` キー押下時、menu accelerator は実発火しない (重要)**: `MenuItemBuilder::with_id("file-copy-clipboard", ...).accelerator("Cmd+Shift+C")` で登録された accelerator は **menubar 表示効果のみ** で、キー押下時の event は OS で menu に吸収されず JS keydown handler に直接届く。ケース 3 (`Cmd+Shift+C` 押下) を 4/4 trials で観測した結果、すべて `source="keydown"` のみで `source="menu"` ログは 0 件。同じパターンは `Cmd+O` / `Cmd+Shift+S` / `Cmd+Z` / `Cmd+Shift+Z` でも同様と推測される (`MenuItemBuilder.accelerator(...)` 全般の挙動)
3. **`[F]` PR (keydown 撤去) は構造的に不可**: 上記 2. により、`Cmd+Z` / `Cmd+Shift+Z` / `Cmd+Shift+S` / `Cmd+Shift+C` の JS keydown を撤去すると **キーボードショートカット自体が完全に効かなくなる** (menu accelerator は menubar 表示のみで実発火しないため)。issue #28 `[F-1]/[F-2]` の元方針は実装不可能なので、`[F]` PR は方針再考から始める必要がある。Source-aware de-dupe (`shouldSuppress({ record })`) は理論上の二重発火対策として残すが、実機では menu route と keydown route が排他的に動作するため de-dupe は冗長 (実害なし)

### シェイプの内部クリップボードと Option+drag による複製

`canvasStore.clipboardShape` は OS クリップボードとは別の、**アプリ内専用のシェイプクリップボード**。`Cmd+C` (Shift なし) で選択中シェイプを格納し、`Cmd+V` (Shift なし) で `clipboardShape` がある時のみ `preventDefault` を呼んで貼付する。`clipboardShape` が空の時は `preventDefault` をスキップするので、ブラウザのデフォルト `paste` イベントが走り `useImageLoader` が OS クリップボード経由の画像ペーストを拾える。OS の画像クリップボードとアプリ内シェイプクリップボードを 1 つの `Cmd+V` で両立させるための分岐。

クローン処理は `src/lib/shapeClipboard.ts` の 2 関数に分かれている (意図的な使い分け):

- `cloneShapeForPaste(source, imageSize)`: 内部クリップボード経由のペースト用。位置を `PASTE_OFFSET = 20` natural ピクセルだけ右下にずらすことで、同じ場所への連続ペーストでも階段状に並ぶ。
- `cloneShapeAt(source, anchor, imageSize)`: Option+drag 用。`onDragEnd` で得た drop 位置を明示的な anchor として渡し、その点をシェイプの新しい原点 (rect/text/mosaic は top-left、arrow は from 端点) に据える。

どちらも `clampToImage` で画像内に収めつつ、新 `id` を `crypto.randomUUID()` で発行する。Arrow は両者とも `to - from` の delta を保ち、向きと長さを保存する。新しいペーストの仕様 (固定オフセット vs 明示位置) を変えたい時は、用途側の関数だけを編集すること — 統合してしまうと逆側の UX が壊れる。

**Option+drag によるシェイプ複製** (`SelectableShape.tsx`) は「**開始時 alt AND 終了時 alt**」の AND 判定。`onDragStart` で `altAtStartRef = event.evt.altKey` を記録し、`onDragEnd` で `altAtStart && event.evt.altKey` の時だけ `cloneShapeAt` を呼んで複製する (源シェイプは動かさず、ドラッグ位置に新クローンを配置)。途中で Option を離せば通常の移動として扱われる (`keyup` リスナで `showAltDragGhost` を即座に閉じる)。「終了時のみ alt」では誤発動するため、AND は必須。元位置に静的な ghost (`showAltDragGhost` state でレンダー) を描くことで「元が動かない」UX を視覚化している。

### 画像の入力

画像は次の 4 経路で入る:

- ペースト (`Cmd/Ctrl + V`) — 先頭の `image/*` クリップボード item
- ウィンドウへのドラッグ&ドロップ — 先頭の `image/*` ファイル
- macOS の「このアプリケーションで開く」 — Finder からのファイル関連付け起動。アプリ未起動時は Rust 側の `RunEvent::Opened` でパスをキューし、フロント初期化時に `take_pending_open_paths` を invoke して取り出す (cold-start drain)。既に起動中なら `file-open-requested` イベントで warm-start listen する
- **File → Open... (`Cmd+O`)** — macOS native メニュー accelerator (`MenuItemBuilder::with_id("file-open", ...)`) → `on_menu_event` で `app.emit("menu-action", "file-open")` → frontend `useMenuAction` が `invoke("pick_and_open_image")` を呼ぶ。Rust 側 `pick_and_open_image` command が `tauri_plugin_dialog::DialogExt` を **直接呼んで** native dialog を開き (JS `open()` の auto-scope-grant を回避)、選ばれた path に `safe_image_canonical` を適用 → 検証通過時のみ `scope.allow_file(&canonical)` + `emit("file-open-requested", [canonical])` で既存 listen 経路に乗せる

`src/lib/useImageLoader.ts` が `paste` / native drag-drop / `file-open-requested` イベントを統合し、`LoadedImage`（HTMLImageElement + 自然サイズ + `source: "paste" | "drop" | "file"` + 任意の絶対パス / ファイル名）を 1 つ発行する。`tauri.conf.json` で `"dragDropEnabled": true` (Tauri native drag-drop を有効化、`useImageLoader.ts:204-226` の `getCurrentWebview().onDragDropEvent` で直接購読) を維持しているため、drop した画像の絶対パスを Rust 側で確定できる。パス検証 (拡張子 whitelist / symlink 拒否 / canonical path 統一) は Rust の `safe_image_canonical` が trust boundary。フロントの `isImagePath` は defense in depth。

**重要**: `[C-4]` の trust boundary 一本化のため、`File → Open...` は frontend の `@tauri-apps/plugin-dialog#open()` を **使わない**。`open()` は path 解決後 plugin 内部で `scope.allow_file(&path)` を自動実行する (tauri-plugin-dialog 2.7.1 / `commands.rs:203`) ため、Rust 側検証より前に renderer の fs scope が広がってしまう。新規追加した `pick_and_open_image` command で Rust 内部 `DialogExt` を直接呼ぶ設計に統一している。

**TOCTOU の honest な scope**: `safe_image_canonical` は **symlink decoy 緩和 + path 文字列不一致排除のみ**。`canonicalize → allow_file → readFile` は path 文字列ベースで分離しているため、親ディレクトリ制御攻撃モデルでは residual race が残る。完全な防御 (`O_NOFOLLOW` FD 保持 / bytes 化) は別 issue で対応する。

### バージョンアップ通知 — 左下 1 スロットへの集約

更新 UI はポップアップを一切出さない (issue #110)。**サイドバー最下部の 1 スロットが「新しいバージョンが存在する」ことだけを意味する** という 1 対 1 対応が設計の核で、これを崩す変更をしないこと:

- `UpdateState`（`useUpdater.ts`）→ 表示の写像は純粋関数 `deriveUpdateNotice`（`src/lib/updateNotice.ts`）に隔離してある。`idle` / `checking` / `upToDate` は `null`（= スロットごと描画しない）。`available` / `downloading` / `readyToInstall` のみ表示。
- **`error` は `origin` で扱いが分岐する**。`"auto"`（起動時の自動チェック）は完全サイレント — オフライン運用が前提でネットワーク不通は正常系。`"manual"`（メニューからのチェック）も左下には出さず StatusBar に一時表示する（更新の有無が未確定なのにベルを出すと 1 対 1 対応が壊れるため）。左下に出るのは `"install"`（インストール失敗）だけで、この時点では更新の実在が確定しているのでベルの意味が保たれ、そのままリトライ導線になる。
- クリック = 即 `downloadAndInstall()`。ただし **`shapes.length > 0` の時だけ** `ConfirmDialog` を挟む（`relaunch()` はアプリ終了と同義のため）。**ここは意図的に Cmd+Q より厳しい**: Cmd+Q は「最後の保存以降に変化したか」で判定する（前述の `selectHasUnsavedShapes`）が、更新インストールと画像差し替えはユーザーがセッション中に明示的に起こす操作で、失われるアノテーションがまだ画面に見えている。保存済みでも確認する側に倒してあるので、`shapes.length` を `selectHasUnsavedShapes` に統一しないこと。`App.tsx` の `handleUpdateNoticeClick` で **シェイプ判定を必ず最初に置く** — notice の種類で先に分岐させると、インストール失敗後の再試行や後述の `relaunch` 実行が無確認で再起動する経路になる（`App.test.tsx` に回帰テストあり）。
- **未保存ガードはクリック時と再起動直前の 2 箇所で評価する**。ダウンロード中もキャンバスは編集可能なので、クリック時の判定だけでは「注釈ゼロで更新開始 → ダウンロード中に描画 → 無確認で再起動」というデータロス経路が残る（`useQuitConfirm.ts:29-40` が警戒しているのと同じ check-then-act のギャップ）。`useUpdater` は install 完了直後に `canRelaunch()`（`App.tsx` が `shapes.length === 0` を返す）を評価し、false なら再起動せず `awaitingRelaunch` で待機する。インストール自体は済んでおり、macOS は実行中バンドルの inode を保持するので待機は安全。ユーザーは左下の「再起動」通知をクリックして（シェイプがあれば確認ダイアログを経て）完了させる。
- `checkForUpdates` には 2 つのガードがある。どちらも消すと退行する:
  1. **世代ガード** (`checkSeqRef`): 起動時の自動チェックが遅延している最中に手動チェックが走ると、後着の古い結果が新しい結果を上書きし `updateRef` まで消える。
  2. **既知更新のスキップ** (`updateRef.current !== null` で即 return): catch 節が `updateRef.current = null` するため、更新発見後の手動チェックが失敗すると通知ごと消えてインストール導線が失われる。
- 手動チェックの導線は `Marianne → Check for Updates...`（`app-check-updates`）**のみ**。スロットは最新時に描画されないので、このメニューを消すと手動確認手段がゼロになる。menu id は `src-tauri/src/lib.rs` と `useMenuAction.ts` で byte 一致必須。
- リリースノートは表示しない。`tauri-plugin-opener` を同梱しない方針のため、GitHub Releases を開く導線も追加しないこと。

### キーボードショートカット

`CanvasArea.tsx` の `keydown` リスナが管理（テキスト入力にフォーカスが当たっている時 / textarea や input にフォーカスがある時はネイティブの編集を尊重するため bail out する）:

| キー                              | 動作                                                      | 補足                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cmd + O`                         | File → Open... 画像を読み込み                             | macOS native menu accelerator のみ (`File` 表示)。Rust の `pick_and_open_image` で dialog 開閉 + 検証 + scope grant                                            |
| `Cmd/Ctrl + Shift + S`            | PNG をファイル保存                                        | ネイティブの保存ダイアログを開く。File → Save As... メニューと併設 (menu accelerator)                                                                          |
| `Cmd/Ctrl + Shift + C`            | PNG をシステムクリップボードへコピー                      | 同期的 Promise ハンドオフが必須 (後述)。File → Copy to Clipboard / toolbar Copy / JS keydown の **三重登録** (menu は best-effort、toolbar/keydown が信頼経路) |
| `Cmd/Ctrl + Z`                    | undo                                                      |                                                                                                                                                                |
| `Cmd/Ctrl + Shift + Z`            | redo                                                      |                                                                                                                                                                |
| `Cmd/Ctrl + C`                    | 選択中シェイプをアプリ内クリップボードへコピー            | 選択モードかつシェイプ選択時のみ                                                                                                                               |
| `Cmd/Ctrl + V`                    | アプリ内クリップボードのシェイプを貼付                    | `clipboardShape` が無い時は `preventDefault` を呼ばないので OS の画像ペーストが動作する                                                                        |
| `v` / `a` / `r` / `t` / `m` / `x` | ツール切替 (select / arrow / rect / text / mosaic / crop) | 画像未読み込み時は無視。`TOOL_SHORTCUTS` (`src/types/tool.ts`) で定義                                                                                          |
| `Enter`                           | クロップ矩形の確定 (crop モード時のみ)                    | `cropImage.ts` の `MIN_CROP_DIM` (8px) 未満ならボタンも Enter も無効                                                                                           |
| `Escape`                          | クロップのキャンセル (crop モード時のみ)                  | `onToolChange("select")` を呼んで select モードへ戻す                                                                                                          |
| `Delete` / `Backspace`            | 選択中シェイプの削除                                      | 選択モード時のみ                                                                                                                                               |

`Cmd+C` / `Cmd+V` (Shift なし) は OS クリップボードには触れずアプリ内専用クリップボードで動作する一方、`Cmd+Shift+C` は PNG 出力という別経路の機能。エクスポートを `Cmd+E` に振り直すなどしないこと: 既存ユーザーの筋肉記憶を壊すうえ、`Cmd+V` の挙動と意味的に対をなしている。

## 規約

- **フォーマッタは oxfmt。** 設定は `.oxfmtrc.json`（printWidth 100、スペース 2、ダブルクォート、セミコロンあり）。バージョンは 1.0 前のため完全固定しており、更新で整形差分が出たら単独のコミットにする。コミット前に `pnpm fmt:check` を回すこと。対象範囲は `ignorePatterns` で `src/` とルート直下の設定・Markdown に限定している（`docs/` / `site/` / `.github/` / `src-tauri/` は対象外）。壊しやすい設定が 3 つある:
  - `pnpm-workspace.yaml` は除外必須。pnpm v11 が install のたびにシングルクォートで書き戻すため、整形対象にするとダブルクォートと衝突し `fmt:check` が落ち続ける。
  - `.claude` は除外必須。oxfmt はリポジトリの `.gitignore` は読むがグローバル gitignore（`~/.config/git/ignore`）を読まないため、git が無視する `.claude/settings.local.json` まで整形しにいく。
  - `sortPackageJson: false` を外すと、oxfmt の既定で `package.json` のキーが並べ替わる。
- **Linter は oxlint**（`.oxlintrc.json`）。ESLint 系は撤去済み（issue #108）。壊しやすい不変条件が多いので変更前に必読:
  - `plugins` を書くと **oxlint のデフォルトプラグイン集合を上書きする**（デフォルトは `unicorn` / `typescript` / `oxc` で **`react` は含まれない**）。`react` を列挙から落とすと **lint は成功したまま React の検査だけが静かに消える**。設定を触ったら必ず `pnpm exec oxlint --print-config` で `plugins` に `react` があること、`react/*` が `deny` であることを目視する。
  - `rules` に列挙している 55 ルールは **旧 ESLint 構成（`tseslint.configs.strict` + `stylistic` + `react-hooks` recommended = 106 ルール）を再現するために明示 `error` 化したもの**。`correctness` カテゴリだけでは `no-explicit-any` / `no-non-null-assertion` / `ban-ts-comment` / `prefer-const` / `no-var` / `no-fallthrough` などが有効にならず、静かにカバレッジが落ちる。**`rules` から項目を削ると `src/test/oxlintConfig.test.ts` が落ちる**（プラグイン欠落 / `correctness` の格下げ / ルールの `warn` 降格も同時に検出する tripwire）。削除が正当な場合はテスト側のベースライン配列も同時に更新すること — 意識的な判断を強制するのがこのテストの目的。現状 106 → 184 ルールで、未カバーは後述の 1 件のみ。
  - 旧構成のうち oxlint で再現できないのは `no-octal` 1 件だけ（oxlint に存在しないが TS strict が legacy octal を拒否するため無害）。旧 `react-hooks/{refs, purity, immutability, set-state-in-effect, preserve-manual-memoization, ...}` の 14 個は、oxlint 1.79 が旧 `react/react-compiler` を分割した **`react/{refs, purity, immutability, set-state-in-render, set-state-in-effect, preserve-manual-memoization, use-memo, void-use-memo, static-components, globals, error-boundaries, incompatible-library}` の 12 ルール**で 1 対 1 にカバーされている。これらは `correctness` 経由でも入るが、上流のカテゴリ変更で静かに落ちないよう `rules` に明示列挙してある。
  - `react/exhaustive-deps` は **`MosaicNode.tsx` の `useEffect` deps 不変条件を守らない**。このルールが報告するのは「effect 本体が参照しているのに deps に無い値」で、MosaicNode の effect 本体は `innerRef` しか参照しない。そのため deps から `props.*` を 1 つ削っても `pnpm lint` は落ちない（oxlint 1.90 / 1.97 で実測）。この不変条件を守る自動検査は無く、レビューで担保する。effect 本体が参照する値の漏れを検出するという通常の用途では、ほかの hooks に対して有効に働いている。
  - 診断の表示名は設定キーと一致しない（`react/exhaustive-deps` → `react-hooks(exhaustive-deps)` と表示される）。抑制コメントに書くのは **設定キー**。
  - `// oxlint-disable-next-line <rule>` は **1 行に収める**。`--` の説明を次行に折り返すと抑制対象がそのコメント行になり効かなくなる（理由は directive の前に別コメントで書く）。`--report-unused-disable-directives` で空振りを検出できる。
  - **React 検査の抑制は必要な 1 ルールだけを行単位で。** oxlint 1.79 で旧統合ルールが分割されたため、`react/refs` を抑制しても同じ範囲の `set-state-in-render` / `purity` / `immutability` は生きたまま残る（1.79 未満では統合ルールのブロック抑制が 14 検査すべてを黙らせる退行を招いた）。`CanvasArea.tsx` の render 中 ref 比較は `react/refs` を **行単位** で 3 箇所抑制しており、直下の `setDraft` / `setTextInput` / `setEditingTextId` / `setCropRect` は検査対象のまま残す必要がある。ルール名を広げたりブロック形式に戻すとこの分離が崩れ、その退行は設定回帰テストでも `--report-unused-disable-directives` でも検出できない。
  - `pedantic` カテゴリと `vitest` プラグインは意図的に入れていない（`App.tsx` の `max-lines` / 既存テストの `require-mock-type-parameters` が大量に出るだけで安全性が上がらない）。
  - **TypeScript 7 を使えているのは oxlint が `typescript` パッケージに依存しないため。** TS 7.0 は JS Compiler API を同梱しないので、ESLint / typescript-eslint に戻すなら `typescript` を 6 系へ戻す必要がある。
- **TypeScript の型設定**: `tsconfig.json` で `noUncheckedIndexedAccess` と `noUnusedLocals` を有効にしているため、配列インデックスの結果は `T | undefined` として扱う必要がある。
- **テスト**は Vitest + jsdom + `@testing-library/react` + `@testing-library/jest-dom`（`src/test/setup.ts` で自動 import）。`vitest.config.ts` で `globals: true` を有効化しているため `describe` / `it` / `expect` の import 不要。純粋モジュール（`drawingGesture`、`imageFit`、`canvasStore` など）は単体テスト、React コンポーネントは Testing Library でテストする。
- **`src/` 内の import** は長い相対パスではなく `@/` エイリアスを使うこと。
- **色プリセット**は `src/types/tool.ts` の `COLOR_PRESETS` / `colorHex` に集約されている。コンポーネント内に hex 文字列をハードコードしないこと。
- **外部依存はプラットフォーム機能で代替できる場合は追加しない。** プロジェクト方針に従い、ブラウザ / Node / Konva で済むものはライブラリ追加を避ける。

## Tauri 統合の注意点

- 開発 URL は `http://localhost:1420` 固定（`vite.config.ts` の `strictPort: true` と `tauri.conf.json` が対応）。片方だけ変更しないこと。
- `src-tauri/capabilities/default.json` の permissions リストは現在 `core:default` / `core:window:allow-set-size` / `core:window:allow-set-position` / `core:window:allow-start-dragging` / `dialog:allow-save` / `fs:allow-write-file` / `fs:allow-read-file` / `updater:default` / `process:default` の 9 個。`core:window:allow-set-size` / `allow-set-position` は `src/lib/windowResize.ts` が画像読み込み時にウィンドウサイズを自動調整し、作業領域からはみ出した時だけ位置を補正するために使う（`center()` は呼ばない。ユーザーが置いた位置を保つため）。`core:window:allow-start-dragging` は、`titleBarStyle: "Overlay"` でタイトルバーを兼ねる ActionBar とツール列上端の帯（`data-tauri-drag-region`）からウィンドウをドラッグするために tauri 内蔵の `drag.js` が呼ぶ（`core:default` に含まれず、欠けるとエラーも出さずにドラッグが効かなくなる。`src/test/tauriConfig.test.ts` が検査する）。Rust 側プラグインを追加するときは capability も同時に追加すること（怠ると `invoke` が ACL で拒否される）。例外は JS から一切呼ばない `tauri-plugin-window-state` で、capability も npm パッケージも持たない。**`tauri-plugin-opener` は意図的に同梱しない** — XSS が webview に注入された場合に `__TAURI_INTERNALS__.invoke('plugin:opener|open_url', ...)` で CSP の `connect-src` を迂回した外部 URL 起動が可能になるため。将来 opener が必要になったら必ず `opener:allow-open-url` を glob で scope 限定（例: `{"url": "https://github.com/takecy/marianne/**"}`）して追加すること。`opener:default` を素のまま使うことは禁止。
- **ウィンドウの位置・サイズは `tauri-plugin-window-state` が保存・復元する**（`RunEvent::Exit` で `~/Library/Application Support/dev.takecy.marianne/.window-state.json` に書く）。フラグは `SIZE | POSITION` のみ: 閉じるボタンは hide なので `VISIBLE` を含めると隠れた状態が保存され、次回起動でウィンドウが出なくなる。プラグインは保存矩形の角が 1 つでも画面内なら位置をそのまま復元するため、`App.tsx` がマウント時に `clampWindowToWorkArea()` で画面内へ引き戻す。crate は `~2.5.0` に固定している（window-state の minor 更新は `tauri` の minor 要求を引き上げることがあり、npm 側 `@tauri-apps/*` との minor 一致が崩れるため。上げるときは tauri 本体の更新と対で行う）。
- フロントは `dist/` にビルドされ、`tauri.conf.json` の `frontendDist` 設定で `../dist` から提供される。

### セルフアップデートに関する不変条件

`tauri-plugin-updater` を運用する上で、以下を破ると壊れる:

1. **manifest version は同期させない**: `package.json` / `src-tauri/tauri.conf.json` / `src-tauri/Cargo.toml` の version は `main` 上ではあえて同期させない（古いままで OK）。リリースで配信される version は `mathieudutour/github-tag-action` が Conventional Commits から算出した値で、`release` ジョブが runner 上で `jq` を使って `src-tauri/tauri.conf.json` の `version` を上書きしてから `tauri build` を呼ぶ。これにより bundled `Info.plist` の `CFBundleShortVersionString` と生成される `latest.json` の `version` がリリースタグと一致する一方、`main` への push は一切発生せず保護ルールと衝突しない。`scripts/bump-version.sh` は廃止済み。
2. **公開鍵 (`plugins.updater.pubkey`) は固定**: 既に配布したアプリは埋め込んだ pubkey でしか署名検証しない。途中で鍵を差し替えると既存ユーザー全員が永遠に更新できなくなる。秘密鍵 `~/.tauri/marianne.key` は 1Password 等にバックアップ必須。
3. **`.tauri/` / `*.key` / `*.key.pub` / `.envrc` / `.env*` はコミット禁止**: `.gitignore` 済。
4. **ローカル build に signing env が必要**: `createUpdaterArtifacts: true` 設定のため、`pnpm tauri build` / `install:local` / `build:dmg` 実行時に `TAURI_SIGNING_PRIVATE_KEY` + `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` env が無いと署名フェーズで落ちる。direnv 等で供給する。
5. **リリースは `tagging-release.yaml` の `workflow_dispatch` 経由のみ**: `tagging` (ubuntu) → `release` (macos-15, `needs: tagging`) の 2 ジョブ構成で 1 ワークフロー内で完結する。`GITHUB_TOKEN` だけで動くため PAT は不要。**手動の `git push origin vX.Y.Z` は禁忌** — ワークフローによる auto-generated note + `releaseId` 紐付け + `tauri-action` 署名フロー + asset 検証を通っていないタグはリリースとして成立せず updater が空振りする。workflow には `concurrency: { group: tagging-release, cancel-in-progress: false }` を必ず設定し、複数 run の並行起動による `/releases/latest` 順序破壊を防ぐこと（古い run が後から `--latest` を奪うと既存ユーザーが downgrade update を引く）。バージョン算出は `mathieudutour/github-tag-action` v7 の既定（Conventional Commits）で、**`type!:` / `BREAKING CHANGE:` は種別を問わず major（0.x → 1.0.0）になる**（v6 は Angular 解析だったため過去の `build(deps)!:` 等は major にならなかった）。算出結果は直後の `Verify computed tag` ステップが「安定版 `vX.Y.Z`・origin 上に存在・起動コミットを指す」を検証してから `createRelease` へ進む。v7 はリリース対象コミット 0 件で空、`main` 以外では push しない preview を出力するため、このステップを外すと存在しないタグ名で release が作られうる。
6. **リリースは必ず `draft: true` で作成し asset 検証後に publish する**: Tauri v2 updater は no-update を `204 No Content` で表現する規約であり、`404` を返すと `@tauri-apps/plugin-updater` の `check()` が reject され `src/lib/useUpdater.ts` が error state に昇格する。`createRelease` を最初に publish 状態で作ると、`latest.json` がまだ upload されていない 15–30 分間、その間に起動した既存ユーザー全員のチェックが失敗する。**起動時の自動チェックの失敗は設計上サイレント**（`origin: "auto"` の error を `updateNotice.ts` が握り潰す）なので、これは救いではなく悪化要因: 更新の存在に気づけないまま、異常の手がかりも画面に出ない（手動チェックしたユーザーだけが StatusBar で失敗を見る）。安全なシーケンスは: (1) `actions/github-script` の `createRelease` を `draft: true, prerelease: false` で実行、(2) `tauri-action` に `releaseId` を渡して draft release に asset upload、(3) `Verify draft release assets` ステップで必須 asset (`latest.json` / `.app.tar.gz` / `.app.tar.gz.sig` / `.dmg`) の存在と `latest.json` 内の `version` / `platforms["darwin-aarch64"].url` / `platforms["darwin-aarch64"].signature` を検証、(4) `gh release edit "$TAG" --draft=false --latest` で publish。これにより `releases/latest/download/latest.json` は新リリース完成時まで旧 release を指し続け、updater の 404 窓が構造的に発生しない。
7. **`relaunch()` は `await update.downloadAndInstall(...)` の解決後にのみ呼ぶ**: progress callback の `Finished` イベントは download 完了の signal であって install 完了ではない。callback 内で `relaunch()` を呼ぶと install が中断される。詳細は `src/lib/useUpdater.ts` のコメント参照。

### その他の CI ワークフロー

リリース用の `tagging-release.yaml` 以外に 2 つの CI ワークフローが PR / push を保護している:

- `.github/workflows/ci.yml`: `main` への push と PR で起動。`pnpm install` → `lint` → `typecheck` → `fmt:check` → `test:run` → `build` → `docs:build` を 15 分タイムアウトで実行する (`docs:build` は Astro Starlight + Mermaid SSR を含むため、Playwright Chromium を pnpm-lock.yaml ハッシュ単位でキャッシュした上で必要時のみインストールする)。これが赤いと PR はマージできない。ローカルでも `pnpm fmt:check` / `pnpm lint` / `pnpm typecheck` / `pnpm test:run` を回しておくと CI 待ちを減らせる。`docs/` 配下を変更した場合は `pnpm docs:build` も手元で通しておく (Mermaid 生成 SVG の `id` と Astro の content-hashed ファイル名が毎回変わるので strict diff 検証はせず、build 成功のみが CI のチェック対象)。
- `.github/workflows/trivy.yaml`: PR と `workflow_dispatch` で起動。`CRITICAL` / `HIGH` の CVE のみを検出してファイルシステム全体をスキャンする。検出時は依存更新 (`pnpm up <pkg>` または `cargo update -p <crate>`) で対処。`MEDIUM` 以下は無視する設定なので、警告レベルの脆弱性で PR が止まることはない。
