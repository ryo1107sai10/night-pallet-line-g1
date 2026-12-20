import assert from 'node:assert/strict'

// Exercise the real studio UI without any live channels, store records or contacts.
export async function tryPractice(page,width,{combined=false,demo=false}={}){
  const root=page.locator('#practice')
  const button=name=>root.getByRole('button',{name,exact:true})
  const click=name=>button(name).click()
  const has=async text=>assert((await root.locator('.pr-talk').innerText()).includes(text),text)
  const answer=async text=>{await root.getByRole('textbox').fill(text);await click('送信')}
  const storage=()=>page.evaluate(()=>[JSON.stringify(localStorage),JSON.stringify(sessionStorage)])
  const before=await storage()
  const requests=[]
  const track=r=>requests.push([r.method(),new URL(r.url()).pathname])
  const shot=async name=>{
    assert.equal(await root.evaluate(d=>[d,...d.querySelectorAll('.pr-left,.pr-talk,.pr-screen,.pr-tools,.pr-editor,.pr-choices,.pr-side')].every(e=>e.scrollWidth<=e.clientWidth+1)),true,'horizontal overflow '+name)
    if(process.env.PRACTICE_SHOTS)await page.screenshot({path:process.env.PRACTICE_SHOTS+'/'+name+'-'+width+'.png'})
  }
  const controls=async action=>{
    if(width<731)await root.getByRole('button',{name:/タグ・操作/}).click()
    await click(action)
  }
  const book=async (what,time)=>{
    await click(what)
    if(what.startsWith('面接'))await shot('calendar')
    await click(time)
    await has('ますか？')
    await click('この内容を確定')
    assert.equal(await button('この内容を確定').count(),0)
  }
  const entry=combined?'この案内を模擬LINEで試す':'模擬LINEで体験する'
  await page.locator('#guide').getByRole('button',{name:entry,exact:true}).first().click()
  await root.waitFor()
  page.on('request',track)
  try{
    await shot('start')
    await click('応募する');await click('通知ありで応募')
    await answer('練習 花子');await answer('サンプル駅')
    await answer('今年25歳');await answer('25〜29歳')
    await has('担当者確認')
    assert.equal(await button('面接予約カレンダーを開く').count(),0)
    await shot('review')
    await click('担当者から再入力を依頼')
    await answer('２５さいです！')
    await has('25歳')
    await shot('intake')
    await book('面接予約カレンダーを開く','19:00')
    await has('模擬予約を確定')
    if(combined)await has('面談予約を受け付けました')
    if(demo)assert((await root.locator('.pr-side .pr-tags').textContent()).includes('面談予約済'))
    await book('日程変更','20:00')
    await has('面接日時を変更しました')
    await shot('booking')
    await click('24時間進める')
    await click('次の予定へ')
    await has('面談のリマインドです。')
    await click('次の予定へ')
    await has('3時間前')
    await shot('reminder')
    await click('OK')
    await click('予約をキャンセル');await click('この内容を確定')
    await has('面接予約をキャンセルしました')
    await controls('ブロック')
    assert(await root.getByRole('textbox').isDisabled())
    await click('ブロックを解除する');await has('ブロックを解除しました')
    await controls('最初からやり直す')
    assert(!(await root.textContent()).includes('練習 花子'))
    await click('応募する');await click('通知なしで応募')
    await answer('練習 次郎');await answer('駅');await answer('25才')
    await book('面接予約カレンダーを開く','21:00')
    await has('通知なしで応募したため')
    await click('閉じる')
    await root.waitFor({state:'detached'})
    assert.deepEqual(requests,[],'no network traffic inside the simulator')
    assert.deepEqual(await storage(),before)
    console.log(width,combined?'intake + graph':'intake','interactive LINE practice: 0 requests and storage unchanged')
  }finally{page.off('request',track)}
}
