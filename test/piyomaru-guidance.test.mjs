import test from 'node:test'
import assert from 'node:assert/strict'
import {suggestTours,tourGuideMeta} from '../dist/tours.js'
import {tourDestination,tourRoutes} from '../public/tour-navigation.mjs'
const tenant='11111111-1111-4111-8111-111111111111',store='22222222-2222-4222-8222-222222222222'

test('困りごとを具体的な操作ツアーへ対応付ける',()=>{
  const cases=[
    ['公式LINEの接続を外して初期化したい','line_reset'],
    ['LINEの接続テストがうまくいかない','line_test'],
    ['GoogleカレンダーがSafariでブロックされる','google_link'],
    ['祝日受付不可と終了日なしで面談枠を作りたい','booking_settings'],
    ['面談予約リンクの期限が切れた','booking_link'],
    ['ブロック解除時のステップを編集したい','basic_step'],
    ['採用タグで絞り込みたい','tags'],
    ['自動配信がオフになって通知が届かない','automation'],
    ['応募フォームを追加したい','forms'],
    ['流入分析のQRコードを作る','sources'],
    ['リッチメニューを変える','rich_menu'],
    ['店長へ手動返信を引き継ぐ','handoff'],
    ['代理店の法人IDを発行したい','agency_register'],
  ]
  for(const [question,expected] of cases)assert.equal(suggestTours(question)[0],expected,question)
  assert.equal(suggestTours('どこを押す？','公式LINEの接続を解除したい')[0],'line_reset')
  assert.ok(!suggestTours('Googleカレンダーの接続を外したい').includes('line_reset'))
  assert.ok(!suggestTours('招待リンクの期限切れ').includes('booking_link'))
  assert.ok(!suggestTours('パスワードをリセットしたい').includes('line_reset'))
  assert.deepEqual(suggestTours('こんにちは'),[])
  assert.equal(Object.keys(tourGuideMeta).length,17)
})
test('操作案内は対象代理店と店舗を固定したアプリ内のページにだけ移動する',()=>{
  assert.equal(tourDestination('master',tenant,store),'/platform/tenants/'+tenant+'/master/?store='+store)
  assert.equal(tourDestination('forms',tenant,store),'/platform/tenants/'+tenant+'/workflows/?use=recruitment&tab=forms&store='+store)
  assert.equal(tourDestination('automation',tenant,store),'/platform/tenants/'+tenant+'/operations/?tab=automation&store='+store)
  assert.equal(tourDestination('platform','',''),'/platform/')
  assert.ok(Object.keys(tourRoutes).every(k=>tourDestination(k,k==='platform'?'':tenant,store).startsWith('/platform/')))
  assert.throws(()=>tourDestination('forms','',store),/対象/)
})
