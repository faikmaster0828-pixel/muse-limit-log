# LIMIT LOG v1.1.1 台帳スキーマ（項目定義）

最終構成 v1.1 ②「台帳の項目定義」に準拠。台帳は **1本のJSONファイル** に統一し、プランごと・モデルごとに別ファイルを作らない。全期間保持する。24時間・168時間は集計時のフィルターであり、古い記録を削除する条件ではない。

ファイル全体の構造：

```json
{
  "tool": "LIMIT LOG",
  "version": "1.1",
  "anonymousId": "（ランダム8文字。例: K7M2P9XA）",
  "timezone": "Asia/Tokyo",
  "segments": [ プラン区間 ],
  "generations": [ 生成記録 ],
  "events": [ イベント記録 ]
}
```

## 1. プラン区間（segments）

| 項目 | 型 | 説明 |
|---|---|---|
| id | string | 区間ID。`FREE-1`、`POWER-1`、`MAXIMUM-1` の形式。同じプランに戻った場合も番号を増やす（例：POWER-2） |
| plan | string | `Free` / `Power` / `Maximum` / `不明` |
| start | string \| null | 区間開始日時（ISO 8601、タイムゾーン付き）。実際にプラン表示が変わった日時。課金日時と異なる場合はこちらを正とする。不明なら null（推測で補完しない） |
| end | string \| null | 区間終了日時。現在の区間は null |
| billingDateTime | string \| null | 課金開始日時（start と別に保持する）。不明なら null |

## 2. 生成記録（generations）

生成1件＝1行。生成IDで重複を排除し、同じIDの記録が更新されたら最新情報で上書きする。生成IDは一度発行したら変更しない（記録を訂正する場合も、IDは変えずに内容だけを直す）。新しいIDを発行する時は、既存のIDと重複しないことを必ず確認する（衝突検査）。

| 項目 | 型 | 説明 |
|---|---|---|
| id | string | 生成ID（重複排除用の一意ID） |
| datetime | string \| null | 依頼日時（ISO 8601、タイムゾーン付き）。不明なら null。「不明」と推測で埋めない |
| segmentId | string \| null | その生成を依頼した時点のプラン区間ID。プラン不明なら null |
| plan | string | `Free` / `Power` / `Maximum` / `不明` |
| seconds | number \| null | 実際に生成された秒数（実測できるものは実測）。バッチ記録の場合は合計秒数 |
| count | number | その行が表す生成件数。通常は1。バッチ集計行のみ2以上 |
| model | string | モデル名・バージョン。分からなければ `不明` |
| modelConfirmed | string | `確定` / `不明` |
| referenceImage | string | `あり` / `なし` / `不明` |
| multiScene | string | `あり` / `なし` / `不明` |
| type | string | `通常` / `実写系` / `アニメ` / `その他` / `不明` |
| result | string | `成功` / `ボツ` / `失敗` / `上限拒否`（定義は下記） |
| errorClass | string \| null | 拒否・失敗時の分類：`24H` / `7D` / `TOKEN` / `REGION` / `CONTENT` / `OTHER` / `UNKNOWN`。該当なしは null |
| errorText | string \| null | 表示されたエラー文言をそのまま保存する。要約しない |
| rejectedRequest | object \| null | 上限拒否された依頼の属性 `{ seconds, model, referenceImage, multiScene }`。コストが分からなければ seconds は null（その場合、上限の上限Uは更新されない） |
| tokenBeforePct | number \| null | 生成直前の週トークン残% |
| tokenAfterPct | number \| null | 生成直後の週トークン残%。差分が実測消費。ただし整数%表示には丸め誤差があり、他のAI機能でも変動するため、動画生成だけの消費と断定しない |
| note | string | 備考（仕様変更などの補足） |
| recordType | string | （任意）行の種別：`single`（通常の生成行）／`aggregate`（複数の生成をまとめた集約行）／`reconstructed`（後から復元して作った再構成行）。省略時は `single` |
| revision | number | （任意）訂正番号。訂正のたびに1ずつ増やす。省略時は未訂正 |
| corrections | array | （任意）訂正履歴。集約行・再構成行にだけ付ける（通常の生成行には付けない）。各要素は `{ datetime, field, before, after, reason }`（いつ・どの項目を・旧値→新値・理由） |
| invalid | boolean | （任意）`true` の場合は無効行（削除・分割により無効化した行）。台帳から消さずに残し、計算と集計から除外する。省略時は `false` |

### 結果（result）の定義

- **成功**：動画生成が完了した。
- **ボツ**：生成は成功したが、利用者が採用しなかった。成功と同じく消費対象。
- **失敗**：生成処理が完了しなかった。動画が途中まで生成されたか、消費が発生したか分からないため、消費量不明として分離する（消費に数えない）。
- **上限拒否**：生成処理が上限によって拒否された。成功生成として計算してはいけない。エラー分類に応じて、対応する制限の上限推定にだけ使う。

### エラー分類（errorClass）の扱い

- `24H`：24時間制限 → 24時間窓の基準点・上限推定にのみ使う
- `7D`：週間動画制限 → 168時間窓の基準点・上限推定にのみ使う
- `TOKEN`：週トークン制限 → トークン制限として別掲し、秒数系の区間には混ぜない
- `REGION`（地域・提供条件）／`CONTENT`（内容・安全性）：上限計算から除外
- `OTHER`／`UNKNOWN`：保留とし、区間は更新しない
- HTTPステータスコードだけで決めつけない（403だから週間上限、429だから24時間上限、とはしない）。エラー原文を必ず保存する。

## 3. イベント記録（events）

生成台帳とは別に、上限到達から回復までの一連の流れを記録する。

| 項目 | 型 | 説明 |
|---|---|---|
| type | string | `上限到達` / `回復確認` / `プラン変更` / `モデル変更` / `週トークン残量変化` / `台帳出力` |
| datetime | string \| null | イベント日時（ISO 8601、タイムゾーン付き） |
| segmentId | string \| null | 対象のプラン区間ID |
| lastSuccessAt | string \| null | （上限到達時）最後に成功した生成の日時 |
| firstRejectionAt | string \| null | （上限到達時）最初に拒否された生成の日時 |
| errorText | string \| null | 拒否エラー全文 |
| errorClass | string \| null | エラー分類 |
| recoveryFirstSuccessId | string \| null | （回復確認時）回復後に最初に成功した生成のID |
| exportId | string \| null | （台帳出力時）提供ID（exportId）。形式は `EXP-YYYYMMDD-NNN` |
| lastGenerationId | string \| null | （台帳出力時）出力対象の最終生成ID |
| includedRows | number \| null | （台帳出力時）収録行数 |
| generationCount | number \| null | （台帳出力時）生成件数合計 |
| snapshotFile | string \| null | （台帳出力時）スナップショットのファイル名（台帳と同じフォルダ内の exports フォルダに保存） |
| snapshotHash | string \| null | （台帳出力時）スナップショットファイルのバイト列に対する SHA-256 ハッシュ |
| detail | string | 補足 |

## 4. データ保持ルール

- 台帳は全期間保持する。削除はユーザーが明示的に要求した場合のみ。
- 生成IDで重複を排除する。同じIDは最新情報で上書きする。
- 生成IDは発行後に変更しない。新規IDの発行時は、既存IDとの衝突がないか確認する。
- 行の削除・分割は、行を消さず `invalid: true` として残す。無効行は計算と集計から除外する。
- 台帳を更新する時は、更新前にバックアップを作り、書き込み後にJSONとして正しく読めることを確認する。失敗した場合は元の台帳を残す。ツールのバージョン更新で台帳を作り直したり初期化したりしない。
- 日時はローカル時刻とUTCオフセットを併記する（ISO 8601形式）。
- モデル名は表記揺れを統一するが、元の表記も note に保持する。
- 不明な値は推測で埋めず、null または `不明` とする。
- 個人が特定できる情報（氏名・メールアドレス・決済情報など）は台帳に含めない。
