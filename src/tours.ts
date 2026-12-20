import { z } from 'zod'
import { type Actor, type DB, Fault, audit, scope, text } from './core.js'
import { platformPrincipal } from './platform.js'

const catalog={
  line:{title:'公式LINEをつなぐ',steps:{
    select_store:['master','#workspace-store','店舗を選ぶ','公式LINEを紐づける店舗を選んでください。'],
    connect:['master','#quick-line','LINE設定ナビから必要な情報を取得','「公式LINE連携 · 設定ナビ」のボタンで公式LINEとLINE Developersの設定ページを開きます。友だち追加リンクで対象LINEを確認し、チャネルID・シークレット・チャネルアクセストークン（長期）を登録します。プロバイダーIDは任意で、登録後にも追加できます。'],
    check_connection:['master','#supervisor-line','Webhookと送受信を確認する','登録後は店舗専用のWebhook URLをコピーし、LINE側のMessaging API設定で検証・利用・再送を設定してください。ここでトークンとWebhookを照合し、送受信テストを行います。'],
  }},
  master:{title:'エールのマスターを管理する',steps:{
    current_master:['master','#supervisor-team','現在のマスターを見る','「エールのマスター管理」で現在の担当者を確認します。'],
    invite:['master','#supervisor-invite','新しいマスターを招待する','「新しいマスターを招待」を開き、候補者のメールアドレスを入力して招待を発行します。招待情報は本人に安全な方法で渡してください。'],
    transfer:['master','#supervisor-team','有効化を確認して引き継ぐ','候補者が招待を有効にしたら表示を更新します。「マスターを切り替える」を押すと、前任者のマスター権限が終了します。'],
  }},
  scenario:{title:'ステップ配信を作る',steps:{
    open_studio:['master','#manage-studio','シナリオ画面を開く','対象の店舗を選び、「ステップ配信を組む」を押してください。'],
    create:['studio','#new','新規シナリオを作る','「新規シナリオ」を押すと、配信フローが開きます。'],
    edit:['studio','#workspace','フローを編集して保存する','開始条件を選び、経路の＋ボタンからメッセージ・待機・分岐を追加します。自動保存と取り消しは編集操作バーで確認できます。'],
    publish:['studio','#inspector','テストして公開する','「テスト」で配信の順序、LINEプレビューと複数条件を確認します。「公開管理」から承認、差分の確認、公開へ進みます。'],
  }},
  calendar:{title:'Googleカレンダーと面談予約をつなぐ',steps:{
    open_interviews:['master','#manage-interviews','面談枠の管理を開く','対象の店舗を選んで「面談枠の管理」を押してください。'],
    calendar:['interview','#google-calendar','Googleカレンダーを選ぶ','新OAuth方式が有効なら「Googleカレンダーと連携」で本人が同意し、メインカレンダーを空き時間照合・予定登録に使用します。従来方式の場合は「Googleからカレンダーを選ぶ」を押します。店舗責任者に依頼する場合は「Googleカレンダー連携依頼リンクを発行」でメールを指定しURLを送ります。本人のGoogle認証後、24時間以内に選択します。連携済みの場合は照合先を確認してください。'],
    hours:['interview','#interview-hours','受付時間を設定する','月曜から日曜まで、受付開始・終了を指定します。定休日は「休み」、複数の受付時間帯は「＋ 時間帯」を押します。祝日と休憩時間も選び、「受付時間を保存する」を押してください。'],
    new_slot:['interview','#staff-calendar-panel','対面面談の枠を登録する','週間カレンダーの「＋」を押すと日時が登録フォームに入ります。所要時間と会場を入力して登録します。「○」「予約」、登録済みの「×」などの枠を押すと詳細が開きます。'],
  }},
  line_reset:{title:'公式LINEの接続を解除・初期化する',steps:{
    account:['master','#line-account-picker, #line-register','対象の公式LINEを確認する','上部の店舗名と公式LINEのアカウント名・@IDを確認します。登録済みの公式LINEがない場合は解除不要です。'],
    reset_button:['master','#line-reset-shortcut, #line-register','赤い接続解除ボタンを開く','「公式LINEの接続を解除する」を押すと、解除の確認欄に移動します。このボタンだけで連携が解除されることはありません。'],
    confirmation:['master','#line-reset, #line-register','解除の範囲と理由を確認する','解除すると旧配信・旧予約リンク・新規予約受付が停止します。確定済みの面談・店舗情報・Googleカレンダーは残ります。本当に必要な場合だけ理由と「連携解除」を入力して確定します。'],
    reconnect:['master','#line-register','再連携する場合','新しい接続情報を登録し、LINE側のWebhook URLを更新して送受信テストを行います。解除前の配信は自動で復活しません。'],
  }},
  line_test:{title:'LINEが届かない・接続テストを確認する',steps:{
    connection:['master','#supervisor-line','対象公式LINEの接続状態を見る','対象の店舗と公式LINEを選び、最初の3項目を確認して保存します。「接続診断」に要確認が出たら案内に沿って修正し、トークンまたはWebhookだけを再診断できます。'],
    tester:['master','#line-tester, #supervisor-line','一般LINEで送受信テスト','「テスト利用者の登録と送信」でコードを発行します。管理・開発権限のない一般LINEからコード付きの1通と「動作確認」を送り、画面でテストを1通送信。LINE受付で4項目目のグレーが解除されます。端末で受信してからチェックして保存します。'],
    delivery:['delivery','#guide-delivery-filter, #content','送信履歴で原因を見る','LINE送信履歴で失敗・結果不明・LINE受付済みを区別します。結果が確認できない通知をむやみに再送せず、トークン・配信設定・友だち状態を確認します。'],
  }},
  google_link:{title:'Googleカレンダーの連携・認証を直す',steps:{
    select:['interview','#google-calendar, #availability','連携先と接続状態を確認する','「空き時間照合」と「予定登録」は別々の設定です。選んだ店舗のGoogleカレンダーを確認します。'],
    connect:['interview','#google-calendar','Googleからカレンダーを選ぶ','「Googleカレンダーを連携（推奨）」を開き、「Googleからカレンダーを選ぶ」を押します。LINE内ブラウザーではなくSafariやChromeから公式のGoogle認証画面を開き、店舗用のアカウントで許可します。ブロック時は表示内容を確認し、許可を迂回しません。'],
    write:['interview','#google-calendar','予約をGoogleにも登録する場合','「予約をGoogleカレンダーにも自動登録する」で書き込み権限と予定登録の状態を確認します。空き時間だけの共有では予約予定を書き込めません。連携完了後に確認用の予約を行います。'],
  }},
  booking_settings:{title:'面談枠・祝日・休憩時間を設定する',steps:{
    hours:['interview','#interview-hours','受付時間・祝日を設定する','曜日別の時間と定休日を指定し、祝日の扱いは曜日どおり・受付不可・専用時間から選びます。24時以降も受付開始日の営業日で判定します。休憩時間も指定でき、保存後の一括公開はこの設定を自動で使用します。'],
    batch:['interview','#slot-batch, #new-slot','受付枠をまとめて設定する','「面談枠をまとめて公開」で期間・所要時間・会場を指定します。曜日・時間帯・祝日・休憩は保存済みの設定を自動で使用します。「終了日なし（自動追加）」を選ぶ場合も、内容をプレビューしてから確定します。'],
    history:['interview','#open-interview-history','予約変更履歴を確認する','「予約変更履歴」で操作担当者・理由・変更前後を確認できます。個別予約の「予約の日程変更・取消」は本人との調整・確認後に理由を記入して実行してください。'],
    blocked:['interview','#availability','個別の予定を受付不可にする','Googleカレンダー連携が有効なら、連携先Googleカレンダーの予定と重なる枠は受付不可になります。定休日や休憩は曜日別の予約受付時間で設定します。確定済み面談は自動取消されません。'],
  }},
  booking_link:{title:'面談予約リンク・本人確認・期限切れを確認する',steps:{
    connection:['master','#supervisor-line','対象公式LINEを確認する','予約案内を送る公式LINEと対象店舗が一致しているか確認します。解除済みの旧接続は使用できません。'],
    booking:['interview','#slot-batch, #new-slot, #interview-hours','予約可能な面談枠を確認する','週間カレンダーで「○ 公開中」「予約 予約済み」「× 受付不可・非公開・受付終了」を確認します。「＋」で個別登録、まとめて公開では曜日と所要時間を指定します。'],
    history:['delivery','#guide-delivery-filter, #content','予約案内・確定通知を確認する','期限切れのLINE予約リンクは元の応募者が公式LINEトークから「面談予約」と送って再取得します。第三者がリンクだけで確定できない本人確認フローを維持し、送信履歴を確認します。'],
  }},
  basic_step:{title:'面談までの基本の型・ブロック解除時のステップ',steps:{
    basic:['studio','#interview-intake','基本の型を開く','「面談までの基本の型」を押し、質問内容・案内文・面談予約・通知を店舗に合わせて編集します。年齢はLINEトーク内で自由入力でき、数字や25歳などの表記を自動認識します。既存の公開内容と下書きを区別します。'],
    refollow:['studio','#interview-unblock','ブロック解除時の案内を設定する','「ブロック解除時のステップ」で基本の型と同じ案内にするか、専用の案内を編集します。設定がなければ基本の型を使用します。'],
    test:['studio','#workbar, #inspector, #library','保存・テスト・公開の確認','下書き保存後、テストとプレビューを確認します。公開はその店舗のLINEと送信条件を確認してから行います。'],
  }},
  tags:{title:'採用タグを作る・タグ別テンプレートを使う',steps:{
    tag:['tags','#guide-tag-rules, #content','採用タグ・配信の設定','自動で付く応募・予約などの採用タグと、手動・条件で追加する店舗タグを区別します。新しいタグは対象店舗で登録します。'],
    template:['studio','#tag-templates','タグ別のステップテンプレートを選ぶ','シナリオスタジオの「タグ別テンプレート」を選び、対象タグ・文面・配信条件を確認して下書きに保存します。'],
    check:['studio','#inspector, #workbar','条件をテストする','該当タグがある人・ない人の両方をプレビューして、意図した条件の人にだけ配信されることを確認します。'],
  }},
  automation:{title:'自動配信がオフ・通知が届かない場合',steps:{
    setup:['master','#store-setup','利用機能とLINE連携を確認する','契約・店舗の利用条件・採用機能・LINE接続が揃っているか確認します。LINEの停止状態と店舗の自動配信設定は別です。'],
    toggle:['automation','#guide-automation-setting, #content','店舗の自動配信設定を確認する','「店舗の自動配信を有効にする」と注意事項を確認します。運用を開始できる状態で、対象店舗を確認して「自動配信設定を保存」します。'],
    log:['delivery','#guide-delivery-filter, #content','送信履歴を確認する','送信失敗・受付済み・結果不明を確認し、配信条件、公開状態、応募者の同意、ブロックや店長対応中の状態を確認します。'],
  }},
  forms:{title:'応募フォームを作る・回答を確認する',steps:{
    create:['forms','#guide-form-channel, #content','応募フォームを開く','対象公式LINEを選び、新規フォームまたは既存フォームを選択します。店舗で応募フォームが無効の場合は、店舗設定から機能を有効にしてください。'],
    edit:['forms','#guide-form-editor, #content','質問・必須項目・公開状態を確認','質問を追加し、回答形式と必須項目を設定して保存します。フォームの公開は対象LINE・必要項目を確認後に行います。'],
    answer:['responses','#content','フォーム回答を見る','「フォーム回答」で送信された回答を店舗別に確認します。応募者の個人情報はAIチャットに入力しないでください。'],
  }},
  sources:{title:'流入分析・専用QRコードを作る',steps:{
    source:['sources','#content','流入分析を開く','対象の公式LINEと流入元の名前を選び、新しい流入経路を登録します。例：求人サイト、SNS、店頭のQR。機能OFFの場合は店舗設定を確認します。'],
    report:['sources','#content','QR・リンクと流入結果を確認する','登録した経路の専用リンクやQRコードを利用します。開封・フォーム回答・予約などの集計を確認し、店舗を取り違えないようにします。'],
  }},
  rich_menu:{title:'リッチメニューを登録・自動切り替えする',steps:{
    menu:['rich-menus','#content','リッチメニュー切り替え画面を開く','対象公式LINEと、通常・予約後・タグ条件に応じたメニューを選びます。リッチメニュー機能がOFFなら店舗設定を確認します。'],
    test:['rich-menus','#content','登録内容とテストを確認する','LINE側に登録済みのメニューを照合し、テスト利用者を選んで切り替えを確認します。端末のトーク画面を開き直して表示を確認します。'],
  }},
  handoff:{title:'店長に返信を引き継ぐ・自動配信を再開する',steps:{
    inbox:['inbox','#guide-inbox-list, #content','LINE受信箱で対象の会話を開く','店舗と応募者の会話を確認します。店長への引き継ぎは対象会話単位で行います。'],
    handoff:['inbox','.guide-thread-handoff, #guide-inbox-list, #content','店長への引き継ぎ時間を指定する','会話内の「店長へ引き継ぐ」で時間を指定します。店長はLINE公式アカウントから手動で返信し、終了後は引き継ぎを解除して自動配信を戻します。'],
  }},
  agency_register:{title:'代理店の法人IDを発行・招待する',steps:{
    create:['platform','#agency-registration','新しい代理店を登録','法人名・ログインID・担当者のメールなど必要な項目を入力します。対象会社と重複がないか確認して登録します。'],
    directory:['platform','#agency-directory-detail, #agency-select','個別招待・担当代理店を確認する','代理店を選び、担当者の招待状況を確認します。期限のある個別招待リンクは本人だけに渡し、パスワードや認証キーを他人と共有しません。'],
  }},
} as const

export type TourId = keyof typeof catalog
export const tourGuideMeta:Record<TourId,{scope:'store'|'agency'|'platform';description:string;keywords:readonly string[]}>={
  line:{scope:'store',description:'公式LINEの初回登録・Webhookの設定',keywords:['公式LINEの連携','公式ラインの連携','line連携','lineをつな','ラインをつな','チャネルid','channel id','messaging api','アクセストークン','公式line作成','公式ライン作成','lineの設定','lineのつなぎ']},
  master:{scope:'agency',description:'担当者の招待・権限の引き継ぎ',keywords:['マスター','担当者','招待リンク','招待期限','ログインでき','パスワード再設定','管理権限','引き継ぎアカウント']},
  scenario:{scope:'store',description:'新規シナリオの作成からテスト・公開',keywords:['新規シナリオ','ステップ','シナリオ','分岐','ドラッグ','配信フロー','下書き','公開']},
  calendar:{scope:'store',description:'Googleカレンダーと面談枠の基本設定',keywords:['面談予約の設定','面接予約の設定','カレンダーと面談','対面予約']},
  line_reset:{scope:'store',description:'接続を外して初回設定からやり直す（北村さん専用）',keywords:['連携解除','接続解除','接続を解除','連携を解除','接続を外','連携を外','lineを外','ラインを外','lineを初期化','ラインを初期化','再連携','初期化','リセット','赤い解除ボタン','line解除','ライン解除']},
  line_test:{scope:'store',description:'LINEの送受信と接続テストの確認',keywords:['接続テスト','送受信','webhook','トークン照合','lineが届か','lineがこない','メッセージが届か','メッセージが送信されない','動作確認','lineが送れ','lineの返信']},
  google_link:{scope:'store',description:'Googleの認可・共有・予定登録',keywords:['google','グーグル','カレンダー連携','カレンダーid','メインカレンダー','カレンダーに反映','書き込み','safari','ブロックされる','グーグルカレンダー','カレンダー接続']},
  booking_settings:{scope:'store',description:'受付時間・祝日・休憩・終了日なし',keywords:['営業時間','開店','閉店','祝日','終了日なし','受付停止','面談枠','面接枠','予約枠','受付時間','30分','受付不可','予定が重な','空き枠']},
  booking_link:{scope:'store',description:'予約URLの期限切れ・LINE本人確認',keywords:['予約リンク','予約url','予約ができない','予約できない','予約の変更','予約のキャンセル','予約確定','有効期限','期限切れ','第三者','いたずら','本人確認']},
  basic_step:{scope:'store',description:'応募から予約までの基本型・ブロック解除',keywords:['基本の型','基本型','面談までの流れ','ブロック解除','ブロックを解除','再追加','年齢制限','年齢分岐','年齢の上限']},
  tags:{scope:'store',description:'自動タグ・手動タグ・タグ別配信',keywords:['タグ付け','タグづけ','採用タグ','タグ別','タグ条件','タグ']},
  automation:{scope:'store',description:'自動配信ON/OFF・送信失敗・リマインド',keywords:['自動配信','配信が止','配信されない','送信履歴','送信できない','リマインド','通知が届か','通知がこない','ステップが届か','配信が遅']},
  forms:{scope:'store',description:'応募フォームの登録・回答確認',keywords:['応募フォーム','回答フォーム','フォーム','回答を送信','応募項目']},
  sources:{scope:'store',description:'求人ごとのリンク・QRと集計',keywords:['流入分析','流入経路','qrコード','流入','求人サイト','流入元']},
  rich_menu:{scope:'store',description:'通常・予約後・タグによるメニュー切替',keywords:['リッチメニュー','rich menu']},
  handoff:{scope:'store',description:'店長の手動返信と自動配信再開',keywords:['店長','手動返信','引き継ぎ終了','店長対応','受信箱','トークに返信','有人対応']},
  agency_register:{scope:'platform',description:'代理店・法人IDの登録、個別招待',keywords:['法人idを発行','法人idの発行','新しい代理店','代理店を登録','代理店登録','代理店を増や','法人契約を追加']},
}
const normalize=(q:string)=>q.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
export function suggestTours(question:string,previous?:string):TourId[]{
  const rank=(q:string)=>{
    const normalized=normalize(q)
    return (Object.keys(tourGuideMeta) as TourId[]).map(id=>{
      const hits=tourGuideMeta[id].keywords.filter(k=>normalized.includes(normalize(k)))
      let score=hits.length?Math.max(...hits.map(k=>normalize(k).length))*10+hits.length:0
      // Specific operations must win over broad words like LINE and "公開".
      if(id==='line_reset'&&score){
        if(!/line|ライン|公式|連携|接続|解除ボタン/.test(normalized)||(/google|グーグル|カレンダー/.test(normalized)&&!/line|ライン/.test(normalized)))score=0
        else score+=200
      }
      if(id==='google_link'&&score&&!/google|グーグル|カレンダー|safari|chrome/.test(normalized))score=0
      if(id==='booking_link'&&/招待|パスワード/.test(normalized)&&!/予約|面談|面接/.test(normalized))score=0
      if(id==='line_test'&&score)score+=40
      if(id==='google_link'&&score&&/google|グーグル|カレンダー/.test(normalized))score+=50
      if(id==='booking_link'&&score&&/予約|リンク|url/.test(normalized))score+=40
      if(id==='master'&&/予約|qr|フォーム/.test(normalized))score=0
      return {id,score}
    }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score)
  }
  let ranked=rank(question)
  if(!ranked.length&&previous&&/どこ|詳しく|どう|次|それ|もう一度|やり方|手順|押す/.test(question))ranked=rank(previous)
  if(!ranked.length&&/line|ライン|公式/.test(normalize(question)))return ['line']
  if(!ranked.length&&/面談|面接|予約/.test(normalize(question)))return ['calendar']
  return ranked.slice(0,3).map(x=>x.id)
}

export function guideList(tours:Record<string,{title:string}>){
  return (Object.keys(tourGuideMeta) as TourId[]).map(id=>({id,title:tours[id].title,scope:tourGuideMeta[id].scope,description:tourGuideMeta[id].description,search_terms:tourGuideMeta[id].keywords}))
}

type Copy = { title?: string; steps: Record<string, { caption?: string; body?: string }> }
type Published = { tour:TourId; revision:number; content:Copy; published_at:Date }

export const tourId = z.custom<TourId>(value => typeof value==='string' && Object.hasOwn(catalog,value))
export const tourInput = z.strictObject({
  revision: z.number().int().min(0).max(2147483646),
  title: text(80),
  steps: z.array(z.strictObject({id:text(48),caption:text(100),body:text(500)})).min(1).max(30),
})

async function authorize(db:DB,credential:string|undefined) {
  const principal=await platformPrincipal(db,credential)
  await scope(db,principal.tenant_id)
  await db.query("SELECT set_config('night.platform_principal',$1,true)",[principal.id])
  return principal
}

function view(id:TourId, published?:Published) {
  const definition=catalog[id]
  return {
    title:published?.content.title??definition.title,
    revision:published?.revision??0,
    published_at:published?.published_at??null,
    steps:Object.entries(definition.steps).map(([id,[page,target,caption,body]])=>({
      id,page,target,
      caption:published?.content.steps[id]?.caption??caption,
      body:published?.content.steps[id]?.body??body,
    })),
  }
}

export async function readTours(db:DB,credential:string|undefined) {
  const actor=await authorize(db,credential)
  const {rows}=await db.query<Published>(`SELECT DISTINCT ON (tour) tour,revision,content,published_at
    FROM tour_revision WHERE tenant_id=$1 ORDER BY tour,revision DESC`,[actor.tenant_id])
  return Object.fromEntries((Object.keys(catalog) as TourId[]).map(id=>[id,view(id,rows.find(row=>row.tour===id))]))
}

export async function publishTour(db:DB,credential:string|undefined,id:TourId,input:z.infer<typeof tourInput>) {
  const actor:Actor=await authorize(db,credential)
  const definition=catalog[id]
  const steps=new Map(input.steps.map(step=>[step.id,step]))
  if(steps.size!==input.steps.length||steps.size!==Object.keys(definition.steps).length){
    throw new Fault(400,'TOUR_STEPS_CHANGED','操作手順を再読み込みしてから編集してください。')
  }
  const content:Copy={steps:{}}
  if(input.title!==definition.title)content.title=input.title
  for(const [key,[,,caption,body]] of Object.entries(definition.steps)){
    const change=steps.get(key)
    if(!change)throw new Fault(400,'TOUR_STEPS_CHANGED','操作手順を再読み込みしてから編集してください。')
    if(change.caption!==caption||change.body!==body)content.steps[key]={
      ...(change.caption!==caption?{caption:change.caption}:{}),
      ...(change.body!==body?{body:change.body}:{}),
    }
  }
  const {rows:[published]}=await db.query<Published>(`INSERT INTO tour_revision (tenant_id,tour,revision,content,published_by)
    SELECT $1,$2,$3::int+1,$4,$5
    WHERE COALESCE((SELECT max(revision) FROM tour_revision WHERE tenant_id=$1 AND tour=$2),0)=$3::int
    ON CONFLICT DO NOTHING RETURNING tour,revision,content,published_at`,
  [actor.tenant_id,id,input.revision,content,actor.id])
  if(!published)throw new Fault(409,'TOUR_UPDATED','ほかの画面で新版が公開されました。編集内容を控え、最新版を読み込んでからお試しください。')
  await scope(db,actor.tenant_id,undefined,true)
  await audit(db,actor.tenant_id,null,actor.id,'tour.publish',actor.id,null,{tour:id,revision:published.revision})
  return view(id,published)
}
