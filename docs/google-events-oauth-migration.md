# Google Calendar OAuth 2.0（予定読み書き）移行仕様

## 現状調査と変更方針

- 現在の連携は `src/interview-availability.ts` に集約されています。従来の OAuth は一覧の取得・空き時間の照合を行い、サービスアカウント方式は Cloud Run の実行環境から IAM Credentials API で短期トークンを取得します。リポジトリからサービスアカウントの JSON キーを読む方式ではありません。
- 予定の作成、更新、取消時は `src/interview-hosts.ts` の同期ワーカーが、保存済みの接続情報を使い、Google Calendar API を呼び出します。
- 従来のサービスアカウント方式、既存の暗号化トークン、店舗単位の権限・データ分離を維持します。新方式を検証するまでは自動移行・既存トークンの置換は行いません。

## 新方式

`googleapis` の Calendar v3 SDK と OAuth2Client を利用します。API 操作は Google が認証した本人の `calendarId: "primary"` のみ。既存の予約同期ワーカーから本アプリが作成した面談イベントだけを作成・変更・削除します。その他の予定は重複照合に使い、予定の本文やタイトルは取得・保存しません。

### 認可フロー

1. マスターが対象店舗を選び「Googleカレンダーと連携」を押します。アプリが認可 URL を発行し、ブラウザーを Google の公式認証へ移動します。
2. `access_type=offline`、`prompt=consent`、`response_type=code`、ランダムな state、PKCE S256 を指定します。state は店舗・ログイン中の管理者に紐づけた一回限りのセッション（10分）で照合します。
3. Google から既存のコールバック URL `/interview/google-return.html` に遷移します。同一オリジンの API で state と管理者セッションを検証してから認可コードをサーバーで交換し、認可された権限と Google が返した本人のメインカレンダーを確認します。
4. refresh token を専用 AES-256-GCM キーで認証付き暗号化し、法人・店舗・認可を管理するスタッフ・メインカレンダーの正式 ID に紐づけます。平文トークン・クライアントシークレット・Googleのログイン情報は画面やログに出しません。既存のカレンダーへの変更は新規認可と空き時間照合に成功した後だけ行います。
5. API 呼び出しはライブラリの自動アクセストークン更新を利用します。失効・取消の `invalid_grant` では `GOOGLE_RECONNECT_REQUIRED` が返り、確認できない枠は予約不可です。同期ワーカーは再連携待ちを記録し、再連携後に同期を再試行します。
6. 連携解除は Google のトークン取消に成功（すでに失効している場合も含む）してから保存トークンを削除します。確定済みの予約と過去に Google へ登録した予定は勝手に削除しません。

### スコープ

| スコープ | 用途 |
| --- | --- |
| `https://www.googleapis.com/auth/calendar.events.owned` | 本人が所有するカレンダーの予定参照・作成・更新・取消（アプリ内ではメインのみ）。全カレンダーへの編集権限を要求しない |
| `https://www.googleapis.com/auth/calendar.events.freebusy` | 既存の FreeBusy API による重複予約防止（calendar.events.owned 単独では FreeBusy は認可されない） |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | メインカレンダーの正式 ID と所有者を確認し、別店舗のカレンダーとの二重紐付けを防ぐ |

Googleは予定編集のスコープを認可画面に表示します。店舗専用のGoogleアカウントを推奨します。公開サービスで新しいセンシティブスコープを用いる場合は、GoogleのOAuth審査・組織管理者の許可が必要になることがあります。検証を通過するまで本番店舗には有効化しません。従来の共有方式は選択できます。

### 外部連携依頼

前回の24時間有効な連携依頼リンクも新方式に対応します。新方式有効店舗で「面談予約をGoogleにも登録する」がオンのとき、相手は指定メールのGoogleアカウントで認証し、確認したメインカレンダーを確定するだけです。サービスアカウントへの共有権限は不要です。既存の読み取り専用依頼は残します。

## 構成・環境変数

- `GOOGLE_CALENDAR_CLIENT_ID` / `GOOGLE_CALENDAR_CLIENT_SECRET` : 既存の OAuth クライアント情報。
- オプション `GOOGLE_CALENDAR_EVENTS_CLIENT_ID` / `GOOGLE_CALENDAR_EVENTS_CLIENT_SECRET` : 新方式の分離したクライアント。両方設定。既存の読み取り用クライアントは変更しないこと。
- `GOOGLE_CALENDAR_REDIRECT_URI` : `PUBLIC_ORIGIN` + `/interview/google-return.html`。Google Auth Platform に完全一致で登録。
- `GOOGLE_CALENDAR_TOKEN_KEY` : 32バイトのbase64専用暗号鍵。Secret Managerに登録する。鍵の紛失で認証情報が使用不能になるため、既存鍵を上書きしない。
- `GOOGLE_CALENDAR_EVENTS_OAUTH_ENABLED` : 初期 false。true で新方式の認可を開始可能。
- `GOOGLE_CALENDAR_EVENTS_OAUTH_STORES` : 検証専用店舗 UUID の JSON 配列。検証中は必ず指定。設定がなければ全管理対象店舗で新規認可可能になるため、全店舗展開前に Google の承認と受入試験を完了する。
- DB migration `060_google_events_oauth.sql` を適用してからアプリ・同期ワーカーを更新。新規カラムは従来データを保持する既定値を設定済み。

## 動作確認手順（実Googleアカウント）

1. 専用テスト用Googleアカウント（他店舗・個人用とは分離）とテスト店舗を用意する。既存本番のGoogleプロジェクト・読取用認可を変更せず、検証用OAuthクライアントを使用するのが望ましい。
2. Google Auth Platform で Calendar API を有効化し、上記3スコープとWebクライアントのリダイレクトURIを登録。テスト公開状態の場合はテストアカウントを登録する。専用暗号鍵を生成し Secret Manager へ登録（値をチャット・Gitに貼らない）。
3. 検証専用店舗のみ許可した新方式を有効にして、Google側でテストアカウント本人が同意する。管理画面で「連携済み」「予定登録の準備済み」を確認。
4. 検証専用店舗の面談予約（架空の応募者、将来日時）を1件確定し、Googleのメインカレンダーに `【面接予約】(応募者名)` が登録されたことを確認。
5. 日程変更後、同じ Google イベントが移動し、イベントが重複しないことを確認。
6. 予約をキャンセルし、Googleのイベントが削除されたことを確認。
7. Googleアカウントから許可を取り消して、アプリの再連携エラーと予約受付保留を確認する。その後アプリの「連携解除を確定」でトークン削除を確認。必要に応じて再連携。
8. 本番展開前に、Googleの審査状態・実機結果を確認し、段階的に店舗許可範囲を広げる。

## 変更ファイル

| ファイル | 変更内容 |
| --- | --- |
| `src/google-events-oauth.ts` | googleapis SDK、認可コード交換、トークン暗号化・自動更新、イベントCRUD、認可取消 |
| `src/interview-availability.ts` | カレンダー状態、認可セッション、店舗別連携、従来方式との分岐、接続解除 |
| `src/app.ts` | 認可開始API、既存コールバックの新方式分岐、接続解除、外部リンク |
| `src/calendar-link-request.ts` | 24時間の外部依頼で本人のOAuth書き込み |
| `src/interview-hosts.ts`, `src/store-health.ts`, `src/workflow-checks.ts` | 予約の同期・日程変更・取消と再連携エラー、管理画面の健康状態 |
| `db/060_google_events_oauth.sql`, `src/schema.ts` | 追加のDBカラム、スキーマ確認 |
| `public/interview/availability.mjs`, `public/interview/staff.mjs`, `public/interview/calendar-setup.mjs`, `public/interview/calendar-connect*.mjs` | 連携・再連携・解除・外部依頼のUI |
| `package.json`, `package-lock.json` | googleapis 追加 |
| `.env.example`, `deploy/runtime-config.mjs`, `deploy/cloud-run.sh` | 環境変数と秘密情報参照 |
| `public/about.html`, `public/privacy.html`, `docs/manual/operation-manual.json`, `src/piyomaru-knowledge.ts`, `src/tours.ts` | 利用方法、データ取扱いと説明 |
| `test/google-events-oauth.test.mjs`, `test/browser/google-smoke.mjs`, `test/registration.test.mjs`, `test/deployment.test.mjs` | OAuth SDK・DB・予定CRUD・回帰・ブラウザー検証 |

| `scripts/google-events-live-smoke.mjs` | 専用の実Googleアカウントを使用した独立した作成・変更・削除検収 |

## 自動試験

`npm run build` 後、`node --test test/google-events-oauth.test.mjs` は実際の googleapis ライブラリをローカルの模擬Google APIと接続する試験です。Google本番アカウントには書き込みません。認可コード・state/PKCE・暗号化されたrefresh token・権限不足・店舗分離・SDKイベント作成/変更/削除・同期ワーカー・再連携・取消・外部依頼を検証します。実機検収は上記手順で別途実施してください。

### 本番DBを使わずに実Googleだけ先行検証する場合

専用のテスト OAuth クライアントで `http://127.0.0.1:38443/interview/google-return.html` を許可します。上記環境変数（`PUBLIC_ORIGIN=http://127.0.0.1:38443`、`GOOGLE_CALENDAR_REDIRECT_URI=http://127.0.0.1:38443/interview/google-return.html`）に加え、`GOOGLE_EVENTS_TEST_ACCOUNT` に専用アカウントのメール、`GOOGLE_EVENTS_TEST_CONFIRM=dedicated-account-and-client` を設定して `node --env-file-if-exists=.env scripts/google-events-live-smoke.mjs` を実行してください。本人が表示されたGoogle認可URLで同意する必要があります。テスト専用アカウントに架空予定1件を作成・移動・削除し、最後に専用認可を取り消します。既存の予定、本番DB、店舗の設定は変更しません。
