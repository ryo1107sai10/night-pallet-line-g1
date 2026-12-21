// No network, regular expressions supplied by users, or generative replies.
// The real chat and the rehearsal use exactly the same decision functions.
export const ops={exact:'完全一致',contains:'含む',prefix:'前方一致',suffix:'後方一致',alias:'類義語',gte:'数値以上',lte:'数値以下',eq:'数値と同じ'}
export const normalizeWord=value=>String(value??'').normalize('NFKC').toLowerCase()
  .replace(/[ァ-ヶ]/g,c=>String.fromCharCode(c.charCodeAt(0)-96))
  .replace(/[\s、。，,！!？?〜~「」『』・\p{Extended_Pictographic}\uFE0F]/gu,'')
const reserved=['応募する','応募取消','通知ありで応募','通知なしで応募','面談確認OK','追加質問に回答','配信停止','停止','全配信停止','面談予約','予約リンクを再発行する','ブロック'].map(normalizeWord)
const aliases=[
 ['経験あり','あります','経験者','経験あります','経験があります','経験はあります','やってました','やっていました','働いてました','働いていました','勤務していました'],
 ['未経験','初めて','はじめて','初','未経験です','経験なし','経験ない','経験はない','経験がない','経験はありません','経験がありません','経験ありません','ないです','やったことない','ありません'],
 ['体入','体験入店','体入だけ','体験のみ'],['希望する','希望します','希望あり','はい'],['希望しない','希望なし','不要','いいえ'],
 ['送迎','送り','送ってもらえますか'],['衣装','制服','ドレス'],['相談したい','相談希望','相談する']
].map(group=>group.map(normalizeWord))
const numeric=t=>/^(?:週|約)?(\d{1,4})(?:日|回|年|ヶ月|か月|時間|日間)?(?:です)?$/.exec(t)?.[1]
const negative=t=>/(?:ない|なし|無し|ありません|未経験|ません|いいえ|不要|違う|なく|無い|以外|したくな|じゃな|ではな)/.test(t)
function matches(raw,op,word){
  const t=normalizeWord(raw),w=normalizeWord(word)
  if(!t||!w)return false
  if(['gte','lte','eq'].includes(op)){
    const n=numeric(t)
    return n!==undefined&&(op==='gte'?+n>=+w:op==='lte'?+n<=+w:+n===+w)
  }
  if(t===w)return true
  if(op==='exact')return false
  const group=op==='alias'&&aliases.find(g=>g.includes(w))
  if(group&&group.some(v=>t===v||t.replace(/(?:です|でした)$/,'')===v))return true
  if(negative(t)!==negative(w))return false
  if(op==='prefix')return t.startsWith(w)
  if(op==='suffix')return t.endsWith(w)
  if(op==='contains')return t.includes(w)
  if(op!=='alias')return false
  const base=t.replace(/(?:です|でした|だよ|ですっ)$/,'')
  return base===w||!!group?.some(v=>base===v||t===v||v.length>=4&&v!=='あります'&&t.endsWith(v))
}
export function tagReferences(settings){
  return [...new Set((settings.questions??[]).flatMap(q=>(q.routes??[]).flatMap(r=>
    [r.add,r.remove,...r.conditions.filter(c=>c.field==='tag').flatMap(c=>c.values)]))).values()].filter(Boolean)
}
export function ruleIssues(settings){
  const errors=[],ids=new Set(),list=settings.questions??[],faqs=settings.faqs??[]
  const check=(ok,message)=>{if(!ok)errors.push(message)}
  const unique=items=>items.every(s=>normalizeWord(s)&&!reserved.includes(normalizeWord(s))&&!/^(?:接続テスト|年齢選択|面談予約|応募取消)/.test(s))&&new Set(items.map(normalizeWord)).size===items.length
  for(const [i,q] of list.entries()){
    const at='追加 '+(i+1)+'「'+q.text.slice(0,14)+'」'
    if(q.id){check(!ids.has(q.id),at+' の識別子が重複しています。');ids.add(q.id)}
    if(q.routes?.length||q.mode==='message')check(!!q.id,at+' の識別子を確認してください。')
    const options=q.choices??[],routes=q.routes??[]
    if(q.mode==='message'){
      check(!options.length&&!routes.length,at+' は案内文です。選択肢や分岐は使えません。')
      check(q.after!=='confirm'||list.some(x=>x.after==='confirm'&&x.mode!=='message'),'面談確定後の案内文には、同じ場所に任意質問も追加してください。')
      continue
    }
    if(['choice','both'].includes(q.mode))check(options.length>=2&&options.length<=10&&unique(options)&&options.every(x=>x.trim().length<=20),at+' の選択肢は重複・操作用の言葉を避け、20文字以内で2〜10個入力してください。')
    else check(!options.length,at+' の回答方法を確認してください。')
    check(unique(routes.map(r=>r.label)),at+' の分岐名を重複しないよう入力してください。')
    const seen=new Set()
    for(const r of routes){
      const label=at+' → '+(r.label||'分岐')
      check(r.conditions.length>0,label+' に条件を入力してください。')
      check(!r.add||r.add!==r.remove,label+' で同じタグを付け外しできません。')
      check(!r.trigger||!!r.add&& !['end','handoff'].includes(r.next),label+' の別配信には付与するタグと継続先が必要です。')
      check(!r.ask||r.ask.trim()&&!r.ask.includes('{{'),label+' の追加質問を確認してください。')
      check(!r.ask||!['handoff','end'].includes(r.next),label+' は終了・引き継ぎ前に質問できません。')
      if(!['next','common','end','handoff'].includes(r.next))check(list.slice(i+1).some(x=>x.id&&x.id===r.next&&x.after===q.after),label+' の移動先を同じ区間の後続項目から選び直してください。')
      for(const c of r.conditions){
        if(c.field!=='self'&&c.field!=='tag')check(list.slice(0,i).some(x=>x.id===c.field&&x.mode!=='message'&&(q.after==='confirm')===(x.after==='confirm')),label+' の参照先がありません。前の質問を選び直してください。')
        check(c.values.length>0&&c.values.every(v=>normalizeWord(v)),label+' にキーワードを入力してください。')
        if(c.field==='tag')check(c.op==='exact'&&c.values.length===1,label+' の判定タグを選んでください。')
        if(['gte','lte','eq'].includes(c.op))check(c.values.length===1&&/^\d{1,4}$/.test(normalizeWord(c.values[0])),label+' には数値を1つ入力してください。')
        if(r.conditions.length===1&&c.field==='self'&&c.op==='exact')for(const v of c.values){
          const key=normalizeWord(v)
          check(!seen.has(key),label+' の完全一致条件が重複しています。');seen.add(key)
          if(q.mode==='choice')check(options.some(o=>normalizeWord(o)===key),label+' の条件に対応する選択肢がありません。')
        }
      }
    }
  }
  const words=faqs.flatMap(f=>f.keys)
  check(unique(words)&&faqs.every(f=>f.keys.length&&f.reply?.trim()),'途中の質問への回答には、重複のないキーワードと返信文を登録してください。')
  return [...new Set(errors)]
}
export function decision(item,raw,previous={},tags=[],faqs=[]){
  const text=normalizeWord(raw)
  const chosen=item.choices?.find(x=>normalizeWord(x)===text)
  const human=['担当者','担当者と話したい','店長と話したい','担当者に代わって','担当者に相談したい'].map(normalizeWord)
  if(human.includes(text)&&(item.routes?.length||faqs.length||item.mode==='both'||item.mode==='choice'))return {kind:'handoff',reason:'担当者希望'}
  const question=/[?？]|ですか[。！!]*$|ますか[。！!]*$|教えて|ありますか|知りたい|できますか/.test(raw)
  if(!chosen&&faqs.length){
    const found=faqs.filter(f=>f.keys.some(k=>text===normalizeWord(k)||question&&text.includes(normalizeWord(k))))
    if(found.length>1)return {kind:'retry',reason:'複数の問い合わせが一致しました。1つずつ質問してください。'}
    if(found.length)return {kind:'faq',reply:found[0].reply,reason:'途中の質問に回答・元の質問を継続'}
    if(question&&item.key!=='age')return {kind:'retry',reason:'登録のない質問です。「担当者」と送ると相談できます。'}
  }
  if(item.mode==='choice'&&!chosen)return {kind:'retry',reason:'下の選択肢からお選びください。'}
  const routes=item.routes??[]
  if(!routes.length)return {kind:'answer',value:chosen??raw}
  if(!chosen&&(/未経験.*(?:経験あり|経験者)|(?:経験あり|経験者|経験はある|働いて).*(?:未経験|ありません)|(?:はい.*いいえ|いいえ.*はい)/.test(text)))
    return {kind:'retry',reason:'回答を1つに絞ってください。'}
  const hits=[]
  for(const [index,r] of routes.entries()){
    if(r.exclude?.some(x=>text.includes(normalizeWord(x))))continue
    const why=[]
    const checks=r.conditions.map(c=>{
      const v=c.field==='self'?raw:previous[c.field]
      const word=c.values.find(x=>c.field==='tag'?tags.includes(x):matches(v,c.op,x))
      if(word)why.push((c.field==='tag'?'タグ':ops[c.op])+'「'+word+'」')
      return !!word
    })
    if(checks.length&&(r.join==='any'?checks.some(Boolean):checks.every(Boolean)))hits.push({kind:'answer',route:r,index,reason:r.label+' ／ '+why.join('・'),value:chosen??raw})
  }
  if(hits.length===1||hits.length&&item.priority)return hits[0]
  if(!hits.length&&item.fallback==='next')return {kind:'answer',value:chosen??raw,reason:'その他 → 次へ'}
  if(!hits.length&&item.fallback==='handoff')return {kind:'handoff',reason:'該当なし'}
  return {kind:'retry',reason:hits.length?'複数の条件に当てはまります。回答を1つに絞ってください。':'回答を確認できませんでした。もう一度お答えください。'}
}
// Use physical plan order, never a user-supplied stage or a backwards link.
export function seek(plan,progress,from,route){
  const skip=progress.skipped??=[],prefix=[]
  let jumping=!!route&&!['next','end','handoff'].includes(route.next)
  for(const q of plan){
    if(Object.hasOwn(progress.answers,q.key)||skip.includes(q.key))continue
    if(jumping&&q.after===from.after&&q.id!==route.next){skip.push(q.key);continue}
    jumping=false
    if(q.mode==='message'){prefix.push(q.text);skip.push(q.key);continue}
    return {item:q,skipped:skip,prefix}
  }
  return {skipped:skip,prefix}
}
export function respondents(plan,answers){
  return Object.fromEntries(plan.filter(x=>x.id&&Object.hasOwn(answers,x.key)).map(x=>[x.id,answers[x.key]]))
}
export function rehearsal(settings){
  const results=[]
  for(const q of settings.questions??[]){
    for(const [i,r] of (q.routes??[]).entries()){
      const prev={},tags=[],samples=[...(q.choices??[])]
      for(const c of r.conditions){
        if(c.field==='self')samples.push(...c.values)
        else if(c.field==='tag')tags.push(...c.values)
        else prev[c.field]=c.values[0]
      }
      const matched=[...new Set([...samples,'回答例'])].find(raw=>decision(q,raw,prev,tags,settings.faqs).index===i)
      results.push({q,label:r.label,sample:matched,prev,tags,ok:!!matched,index:i})
    }
    for(const choice of q.choices??[])if(q.routes?.length){
      const d=decision(q,choice,{},[],settings.faqs)
      results.push({q,label:'選択肢「'+choice+'」',sample:choice,ok:d.kind!=='retry',reason:d.reason})
    }
  }
  for(const f of settings.faqs??[])for(const key of f.keys){
    const d=decision({key:'station'},key,{},[],settings.faqs)
    results.push({label:'途中の質問「'+key+'」',sample:key,ok:d.reply===f.reply})
  }
  return results
}

// A detail question is part of the chosen route. Only consume the original
// answer once the detail has been received. Never count an FAQ as an answer.
export function takeAnswer(plan,progress,item,raw,tags,faqs){
  const detail=progress.detail
  const d=decision(detail?{key:'detail',mode:'both'}:item,raw,respondents(plan,progress.answers),tags,faqs)
  if(d.kind==='faq')return d
  if(d.kind==='retry'){
    progress.misses=(progress.misses??0)+1
    if(progress.misses<2)return d
    return {...d,kind:'handoff',reason:'回答を2回確認できませんでした。'}
  }
  progress.misses=0
  if(d.kind==='handoff'||['handoff','end'].includes(d.route?.next))return {...d,kind:d.route?.next==='end'?'end':'handoff'}
  if(detail){
    const route=item.routes[detail.index]
    ;(progress.details??=[]).push({label:'追加質問・'+route.ask,value:raw})
    delete progress.detail
    progress.answers[item.key]=detail.answer
    return {kind:'answer',route:{...route,reply:'',add:'',remove:'',trigger:false}}
  }
  if(d.route?.ask){
    progress.detail={index:d.index,answer:d.value}
    return {...d,kind:'detail'}
  }
  progress.answers[item.key]=d.value
  return d
}

// Try a bounded, deterministic conversation per route. This is separate from
// matching a condition in isolation: earlier answers may skip the target.
export function examplePath(plan,test,faqs=[]){
  const progress={answers:{}},tags=new Set(test.tags??[]),steps=[]
  let current=seek(plan,progress).item
  for(let i=0;current&&i<plan.length;i++){
    const isTarget=current.id===test.q.id
    const sample=test.prev?.[current.id]
    const candidates=isTarget?[test.sample]:[sample,...current.choices??[],...current.routes?.flatMap(r=>r.conditions.filter(c=>c.field==='self').flatMap(c=>c.values))??[],'回答例']
    let picked
    for(const v of candidates.filter(Boolean)){
      if(current.mode==='choice'&&!current.choices?.includes(v))continue
      const d=decision(current,v,respondents(plan,progress.answers),[...tags],faqs)
      if(isTarget)return {ok:test.index===undefined?d.kind!=='retry':d.index===test.index,steps:[...steps,v],reason:d.reason}
      if(d.kind!=='answer'||['end','handoff'].includes(d.route?.next))continue
      const next=seek(plan,{answers:{...progress.answers,[current.key]:v},skipped:progress.skipped},current,d.route)
      if(!next.item||plan.indexOf(next.item)>plan.findIndex(x=>x.id===test.q.id))continue
      picked={v,d,next};break
    }
    if(!picked)break
    const {v,d,next}=picked
    steps.push(v);progress.answers[current.key]=v;progress.skipped=next.skipped
    if(d.route?.remove)tags.delete(d.route.remove)
    if(d.route?.add)tags.add(d.route.add)
    if(d.route?.ask)steps.push('補足の回答例')
    current=next.item
  }
  return {ok:false,steps,reason:'手前の分岐で到達できません。模擬LINEでご確認ください。'}
}
