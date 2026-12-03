import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {chromium,webkit} from 'playwright'

// Real page assets with synthetic API data only. No credentials or external calls.
const origin='http://127.0.0.1:48101'
const store={id:'demo-store',name:'検証店舗',timezone:'Asia/Tokyo'}
const session={actor:{role:'admin',agency:false},stores:[store]}
const definitions=Array.from({length:22},(_,i)=>({tag_key:'tag-'+i,label:'検証タグ '+i,category:'応募',active:true,revision:1,add_events:[],remove_events:[]}))
const subjects=Array.from({length:18},(_,i)=>({id:'applicant-'+i,applicant_name:'検証応募者 '+(i+1),channel_label:'検証LINE',notices:true,revision:1,tags:['tag-0']}))
const customers=subjects.map((person,i)=>({id:person.id,display_name:'検証顧客 '+(i+1),channel_label:person.channel_label,tags:[]}))
const base='/api/v1/stores/'+store.id
const responses=new Map([
  ['/api/v1/session',session],
  [base+'/workflows/recruitment/settings',{recruitment_enabled:true,recruitment_tags_enabled:true,forms_enabled:true}],
  [base+'/workflows/recruitment/tags',{enabled:true,revision:1,definitions,events:{follow:'友だち追加'},categories:['応募'],total:subjects.length,page:1,subjects,scenarios:[],campaigns:[]}],
  [base+'/features',{tags_enabled:false}], [base+'/customers',customers], [base+'/staff-options',[]],
  [base+'/recruitment',[]]
])
async function routePage(route){
  const url=new URL(route.request().url())
  if(url.origin!==origin)return route.abort()
  if(responses.has(url.pathname))return route.fulfill({json:responses.get(url.pathname)})
  if(url.pathname.startsWith('/api/'))return route.fulfill({status:404,json:{message:'Unexpected mock path'}})
  const relative=url.pathname.replace(/^\/static\//,'/').replace(/^\//,'').replace(/\/$/,'/index.html')
  const asset=resolve('public',relative)
  if(!asset.startsWith(resolve('public')+'/'))return route.abort()
  try{
    const body=await readFile(asset)
    const type=asset.endsWith('.html')?'text/html; charset=utf-8':asset.endsWith('.css')?'text/css':asset.endsWith('.mjs')?'text/javascript':'application/octet-stream'
    return route.fulfill({body,contentType:type})
  }catch{return route.fulfill({status:404,body:'Not found'})}
}
async function wheelToBottom(page){
  // Wheel input is deliberate: scrollIntoView() can scroll even an overflow:hidden element.
  await page.mouse.move(120,450)
  for(let i=0;i<22;i++){
    await page.mouse.wheel(0,1050)
    await page.waitForTimeout(55)
    const state=await page.evaluate(()=>({y:scrollY,max:document.scrollingElement.scrollHeight-innerHeight}))
    if(state.y>0&&state.max-state.y<3)return
  }
  assert.fail('The document cannot be scrolled to the bottom')
}
async function expectScrollable(page,target){
  const state=await page.evaluate(()=>({body:getComputedStyle(document.body).overflowY,main:getComputedStyle(document.querySelector('main')).overflowY,height:document.scrollingElement.scrollHeight,viewport:innerHeight,width:document.documentElement.scrollWidth,screen:innerWidth}))
  assert.ok(!['hidden','clip'].includes(state.body),'Document scroll is locked')
  assert.ok(!['hidden','clip'].includes(state.main),'Main content is clipped')
  assert.ok(state.height>state.viewport+300,'Long content must extend beyond the viewport')
  assert.ok(state.width<=state.screen,'No horizontal document overflow')
  await wheelToBottom(page)
  const rect=await target.boundingBox()
  assert.ok(rect&&rect.y>=0&&rect.y+rect.height<=state.viewport+2,'Last control must be visible after scrolling')
}
for(const [engine,name] of [[chromium,'Chromium'],[webkit,'WebKit']]){
  const execPath=engine===chromium?process.env.NPL_CHROMIUM_EXEC:process.env.NPL_WEBKIT_EXEC
  const browser=await engine.launch({headless:true,...(execPath?{executablePath:execPath}:{})})
  try{
    for(const width of [1366,390]){
      const page=await browser.newPage({viewport:{width,height:720}})
      const errors=[]
      page.on('pageerror',error=>errors.push(error.message))
      await page.route('**/*',routePage)
      await page.goto(origin+'/workflows/?store='+store.id+'&use=recruitment&tab=tags')
      await page.getByRole('heading',{name:'タグ絞り込み配信',exact:true}).waitFor({state:'attached'})
      const bottom=page.getByRole('link',{name:'ステップ配信を開く',exact:true})
      await expectScrollable(page,bottom)
      // The last record's accordion must genuinely be operable.
      const last=page.locator('.tag-subject').last().getByText('タグを編集',{exact:true})
      await last.click()
      assert.equal(await last.locator('..').evaluate(el=>el.open),true)
      await wheelToBottom(page)
      assert.ok((await bottom.boundingBox()).y>=0)
      await page.goto(origin+'/operations/?store='+store.id)
      const lastCustomer=page.getByText('検証顧客 18',{exact:true}).locator('..')
      await lastCustomer.waitFor({state:'attached'})
      await expectScrollable(page,lastCustomer.getByText('手動登録のシナリオを開始',{exact:true}))
      // The operator sees a separate unresolved age task, and can resume only
      // via the explicit confirmation. The browser test never sends real LINE.
      let resumed=false
      const review={id:'review-fixture',revision:5,name:'架空確認者',channel_label:'検証LINE',received_at:new Date().toISOString(),expires_at:new Date(Date.now()+3600000).toISOString()}
      await page.route('**/recruitment-intake/age-reviews**',route=>{
        if(route.request().method()==='POST'){
          assert.equal(new URL(route.request().url()).pathname,base+'/recruitment-intake/age-reviews/'+review.id+'/resume')
          assert.deepEqual(route.request().postDataJSON(),{revision:5})
          resumed=true
          return route.fulfill({json:{saved:true}})
        }
        return route.fulfill({json:resumed?[]:[review]})
      })
      await page.goto(origin+'/workflows/?store='+store.id+'&use=recruitment&tab=recruitment')
      await page.getByRole('heading',{name:'年齢の担当者確認（1件）'}).waitFor()
      await page.getByText('架空確認者',{exact:true}).waitFor()
      page.once('dialog',dialog=>dialog.accept())
      await page.getByRole('button',{name:'年齢の再入力を依頼',exact:true}).click()
      await page.getByRole('heading',{name:'年齢の担当者確認（0件）'}).waitFor()
      assert.equal(resumed,true)
      assert.deepEqual(errors,[])
      console.log(name+' '+width+'px: tag page and customer ledger can scroll to the last control')
      await page.close()
    }
    const studio=await browser.newPage({viewport:{width:1366,height:720}})
    await studio.route('**/*',route=>new URL(route.request().url()).pathname==='/studio/studio.mjs'?route.fulfill({body:'',contentType:'text/javascript'}):routePage(route))
    await studio.goto(origin+'/studio/')
    const layout=await studio.evaluate(()=>({body:getComputedStyle(document.body).overflowY,main:getComputedStyle(document.querySelector('main')).overflowY,layout:getComputedStyle(document.querySelector('#layout')).display}))
    assert.deepEqual(layout,{body:'hidden',main:'hidden',layout:'grid'},'Keep the dedicated studio workbench layout')
    await studio.close()
  }finally{await browser.close()}
}
