import {ops,decision,rehearsal,ruleIssues,examplePath} from './intake-rules.mjs'
import {intakePlan} from './interview-intake-template.mjs?v=routes-20261221'
const templates=[
 ['経験の有無','ナイトワークの経験はありますか？',['経験あり','未経験','体入だけ','相談したい']],
 ['希望勤務日数','週に何日くらい働きたいですか？',['週1日','週2〜3日','週4日以上','相談したい']],
 ['希望時間','どの時間帯を希望しますか？',['早い時間','深夜帯','終電まで']],
 ['応募目的','今回のご希望を教えてください。',['面接希望','体験入店希望','相談したい']],
 ['勤務開始時期','いつから勤務できますか？',['即日','今週中','来月以降','相談したい']],
 ['送迎','送迎は希望しますか？',['希望する','希望しない','相談したい']],
 ['衣装レンタル','衣装レンタルを希望しますか？',['必要','不要','相談したい']],
 ['勤務形態','どの勤務形態を希望しますか？',['レギュラー','アルバイト','相談したい']],
 ['面接方法','ご希望の面接方法を教えてください。',['対面','オンライン','相談したい']],
 ['応募経路','何を見て応募しましたか？',['求人サイト','SNS','紹介','その他']],
 ['質問・相談','ご質問やご相談はありますか？',['このまま進む','相談したい']]
]
const faqSamples=[
 ['送り・送迎','送り、送迎、送ってもらえますか'],['給与の受取日','日払い、即日払い'],['給与条件','時給、給料、バック'],
 ['体験入店','体入、体験入店'],['衣装','衣装、制服、ドレス'],['勤務条件','ノルマ、罰金'],['研修','未経験、初心者'],
 ['飲酒','飲酒、お酒、飲めない'],['所在地','場所、住所、アクセス'],['持ち物','持ち物、必要書類'],['予約の変更','予約変更、日程変更、キャンセル']
]
const tokens=s=>s.split(/[、,，\n]/).map(x=>x.trim()).filter(Boolean)
const modes={free:'自由入力',choice:'選択ボタン',both:'ボタンと自由入力',message:'案内文のみ（回答不要）'}
const destinations={next:'次へ進む',common:'残りの追加項目を飛ばして合流',handoff:'担当者に引き継ぐ',end:'自動案内を終了'}
const options=rows=>Object.fromEntries(rows.map(([label],i)=>['t'+i,label]))
export const questionId=()=> 'q_'+crypto.randomUUID()
function route(label='',keywords=[label]){
  return {label,join:'all',conditions:[{field:'self',op:'exact',values:keywords}],next:'next'}
}
export function template(index){
  const [,text,choices]=templates[index]
  const routes=choices.map((label,i)=>{
    const r=route(label)
    r.reply='「'+label+'」で承りました。'
    if(label==='相談したい'){r.next='handoff';r.reply='担当者がご相談を伺います。こちらでお待ちください。'}
    if(index===0&&i<3){
      r.conditions[0].op='alias'
      if(i===0){
        r.ask='これまでに働いた業種を教えてください。'
        r.reply='ご経験について、もう少し教えてください。'
      }
      if(i===1)r.reply='初めての方には、面接でお仕事の流れをご説明します。'
    }
    return r
  })
  return {text,mode:'both',choices:[...choices],routes}
}
export function describeRules(q){
  const summary=[q.text,modes[q.mode??'free'],q.choices?.join('・')]
  for(const r of q.routes??[]){
    const words=r.conditions.map(c=>c.field+' '+ops[c.op]+' '+c.values.join('／')).join(r.join==='all'?' ＋ ':' または ')
    summary.push([r.label,words,r.exclude?.length?'除外 '+r.exclude.join('・'):'',r.reply,r.ask,r.add?'＋'+r.add:'',r.remove?'−'+r.remove:'',r.trigger?'タグ配信あり':'',destinations[r.next]??'指定先 '+r.next].filter(Boolean).join(' → '))
  }
  if(q.routes?.length)summary.push((q.priority?'上から優先':'重複時は再確認')+' ／ その他 '+({next:'次へ',handoff:'担当者',retry:'再確認'})[q.fallback??'retry'])
  return summary.filter(Boolean).join('\n')
}
export function ruleEditor({node,button,field,tags,draft,mark,redraw,record,restore,practice}){
  const list=draft.questions??[],hint=t=>node('small',t,'field-hint'),btn=(t,fn)=>button(t,fn,'route-btn')
  const edit=(label,x,k,max=100)=>field(label,x[k],v=>{if(v.trim())x[k]=v;else delete x[k];mark()},{type:'textarea',event:'input',attributes:{maxlength:max,rows:2}})
  function keywords(label,x,k){return field(label,(x[k]??[]).join('、'),v=>{x[k]=tokens(v);mark()},{event:'input'})}
  const select=(label,value,items,fn)=>field(label,value,fn,{items})
  function section(title,open=false){
    const d=node('details',null,'route-box');d.open=open;d.append(node('summary',title));return d
  }
  function question(q,card){
    const body=node('div',null,'route-editor')
    card.append(body)
    const at=list.indexOf(q)
    function show(focus){
      body.replaceChildren()
      const mode=q.mode??'free'
      const refresh=()=>{mark();show()}
      const existing=!!(q.routes?.length||q.choices?.length)
      const pick=select('おすすめの型','',{'':'テンプレートから選ぶ',...options(templates)},v=>{
        if(!v)return
        if((existing||q.text.trim())&&!confirm('この追加項目の質問文と条件をテンプレートに置き換えますか？')){pick.querySelector('select').value='';return}
        delete q.priority;delete q.fallback
        Object.assign(q,template(+v.slice(1)));redraw(q)
      })
      const type=select('回答方法',mode,modes,v=>{
        if((v==='message'&&existing||v==='free'&&q.choices?.length)&&!confirm('この形式で使えない選択肢や分岐を外しますか？')){type.querySelector('select').value=mode;return}
        q.mode=v
        if(v==='message'){delete q.routes;delete q.priority;delete q.fallback}
        if(v==='message'||v==='free')delete q.choices
        else q.choices??=['はい','いいえ']
        redraw(q)
      })
      const pair=node('div',null,'route-pair');pair.append(type,pick);body.append(pair)
      if(mode==='message'){body.append(hint('この文を次の案内とまとめて送り、回答を待ちません。'));return}
      if(q.choices){
        const choices=node('div',null,'route-options')
        q.choices.forEach((x,i)=>{
          const line=node('div',null,'route-choice')
          line.append(field('選択肢 '+(i+1),x,v=>{const old=q.choices[i];q.choices[i]=v
            for(const r of q.routes??[]){
              if(r.label===old)r.label=v
              for(const c of r.conditions)if(c.field==='self')c.values=c.values.map(y=>y===old?v:y)
            }
            mark()
          },{event:'input',attributes:{maxlength:20}}),btn('外す',()=>{q.choices.splice(i,1);refresh()}))
          line.querySelector('input').onchange=()=>{
            for(const [j,r] of (q.routes??[]).entries()){
              const block=body.querySelectorAll(':scope > details')[j]
              if(!block)continue
              block.querySelector('summary').textContent=(j+1)+'　'+r.label+' → '+(destinations[r.next]??'指定した項目へ')
              block.querySelector('input').value=r.label
              block.querySelectorAll('.route-condition input').forEach((input,k)=>{input.value=r.conditions.filter(c=>c.field!=='tag')[k].values.join('、')})
            }
          }
          choices.append(line)
        })
        if(q.choices.length<10)choices.append(btn('＋ 選択肢を追加',()=>{q.choices.push('選択肢'+(q.choices.length+1));refresh()}))
        body.append(choices)
      }
      const routes=q.routes??[]
      if(!routes.length){
        body.append(btn('回答によって分岐する',()=>{
          q.routes=q.choices?.map(v=>route(v))??[route('条件1',[])]
          mark();show(0)
        }))
        return
      }
      body.append(node('strong','回答による分岐　'+routes.length+'件'),hint('条件ごとに返信や次の質問を変えられます。空欄の操作は実行しません。'))
      routes.forEach((r,i)=>{
        const block=section((i+1)+'　'+r.label+' → '+(destinations[r.next]??'指定した項目へ'),focus===i)
        const controls=node('div',null,'route-inner')
        const redrawRule=()=>{mark();show(i)}
        controls.append(field('分岐名',r.label,v=>{r.label=v;block.firstChild.textContent=(i+1)+'　'+v;mark()},{event:'input',attributes:{maxlength:40}}))
        if(r.conditions.length>1)controls.append(select('条件の組み合わせ',r.join,{all:'すべて一致（AND）',any:'いずれか一致（OR）'},v=>{r.join=v;mark()}))
        for(const [j,c] of r.conditions.entries()){
          const line=node('div',null,'route-condition')
          const sources={self:'この質問への回答',tag:'現在の採用タグ'}
          for(const old of list.slice(0,at))if(old.mode!=='message'&&old.id&&(q.after==='confirm')===(old.after==='confirm'))sources[old.id]='前の回答　'+old.text
          if(!sources[c.field])sources[c.field]='参照先を選び直してください'
          line.append(select('判定する内容',c.field,sources,v=>{c.field=v;c.op='exact';c.values=[];redrawRule()}))
          if(c.field==='tag')line.append(select('持っているタグ',c.values[0]??'',tags(c.values[0]),v=>{c.values=v?[v]:[];mark()}))
          else line.append(select('一致の方法',c.op,ops,v=>{c.op=v;mark()}),keywords('キーワード（複数は「、」で区切る）',c,'values'))
          if(r.conditions.length>1)line.append(btn('この条件を外す',()=>{r.conditions.splice(j,1);redrawRule()}))
          controls.append(line)
        }
        const next={...destinations}
        for(const x of list.slice(at+1))if(x.after===q.after&&x.id)next[x.id]='移動　'+x.text
        if(!next[r.next])next[r.next]='移動先を選び直してください'
        controls.append(edit('このときの返信',r,'reply',850),select('次の動作',r.next,next,v=>{r.next=v;if(['handoff','end'].includes(v)){delete r.ask;delete r.trigger}redrawRule()}))
        if(!['handoff','end'].includes(r.next))controls.append(edit('この人だけに続けて聞く質問',r,'ask'))
        const more=section('詳細設定・タグ・複数条件')
        if(r.conditions.length<6)more.append(btn('＋ 条件を追加',()=>{r.conditions.push({field:'self',op:'contains',values:[]});redrawRule()}))
        more.append(keywords('除外キーワード',r,'exclude'))
        for(const [k,title] of [['add','付ける採用タグ'],['remove','外す採用タグ']])more.append(select(title,r[k]??'',tags(r[k]),v=>{if(v)r[k]=v;else delete r[k];if(!r.add)delete r.trigger;mark();trigger.hidden=!r.add}))
        const trigger=node('div')
        trigger.hidden=!r.add
        if(!['end','handoff'].includes(r.next))trigger.append(field('このタグで始まる別の配信も起動する',r.trigger,v=>{r.trigger=v;mark()},{type:'checkbox'}),hint('通常はタグの変更だけです。起動は通知に同意済みで、タグが新たに付いた場合に限ります。対象の公開ステップを1件にしてください。'))
        more.append(trigger)
        controls.append(more)
        const order=node('div',null,'extra-tools')
        for(const offset of [-1,1])if(routes[i+offset])order.append(btn(offset<0?'優先順を上げる':'優先順を下げる',()=>{routes.splice(i,1);routes.splice(i+offset,0,r);mark();show(i+offset)}))
        order.append(btn('この分岐を削除',()=>{routes.splice(i,1);refresh()}))
        controls.append(order);block.append(controls);body.append(block)
      })
      if(routes.length<10)body.append(btn('＋ 分岐条件を追加',()=>{routes.push(route('条件'+(routes.length+1),[]));mark();show(routes.length-1)}))
      body.append(select('一致しないとき',q.fallback??'retry',{retry:'再確認し、2回で担当者へ',next:'その他として次へ',handoff:'担当者に引き継ぐ'},v=>{q.fallback=v;mark()}),
        field('複数一致なら上の分岐を優先する',q.priority,v=>{q.priority=v;mark()},{type:'checkbox'}),hint('オフの場合は聞き直します。質問順を戻す移動はできません。'))
      const sample=node('p',null,'route-check')
      body.append(field('試しに回答して判定を見る','',v=>{
        const d=decision(q,v,{},[],draft.faqs)
        sample.textContent=(d.reason??'次へ')+'　'+(d.route?.reply??d.reply??'')
      },{event:'input',attributes:{placeholder:'例　初めてです'}}),hint('ここでは以前の回答・タグなしで判定します。実際の順番は模擬LINEで確認できます。'),sample)
    }
    show()
  }
  function faqPanel(){
    const panel=section('応募途中の質問に自動回答　'+(draft.faqs?.length??0)+'件')
    const rows=node('div',null,'route-inner');panel.append(rows)
    function paint(){
      rows.replaceChildren(hint('登録したキーワードだけの入力、またはその言葉を含む質問に返信し、聞いていた項目に戻ります。条件や金額は店舗に確認した内容だけをご入力ください。'))
      for(const [i,f] of (draft.faqs??[]).entries()){
        const line=node('div',null,'route-condition')
        line.append(keywords('問い合わせの言葉（「、」区切り）',f,'keys'),edit('店舗の回答',f,'reply',850),btn('この回答を外す',()=>{draft.faqs.splice(i,1);mark();paint()}))
        rows.append(line)
      }
      if((draft.faqs?.length??0)<24)rows.append(select('よくある質問を追加','',{'':'種類を選ぶ',custom:'自分で入力',...options(faqSamples)},v=>{
        if(!v)return
        ;(draft.faqs??=[]).push({keys:v==='custom'?[]:tokens(faqSamples[+v.slice(1)][1]),reply:''})
        mark();paint()
      }))
      panel.firstChild.textContent='応募途中の質問に自動回答　'+(draft.faqs?.length??0)+'件'
    }
    paint();return panel
  }
  function report(){
    const panel=section('公開履歴・分岐別の応募率と予約率')
    panel.append(hint('同じ版・分岐を通った人数のうち、その後の応募完了と現在の確定予約を集計します。予約後の質問は回答人数のみです。復元先は下書きです。'))
    if(!record.history?.length)panel.append(hint('分岐を公開すると、ここに実績と公開履歴が表示されます。'))
    for(const v of record.history??[]){
      const row=section('第'+v.revision+'版　'+new Date(v.published_at).toLocaleString('ja-JP')+(record.live_revision===v.revision?'　公開中':''))
      row.append(hint('追加項目　'+(v.settings.questions??[]).length+'件'))
      for(const q of v.settings.questions??[])row.append(node('p',q.text))
      for(const m of (record.metrics??[]).filter(x=>x.revision===v.revision)){
        const percent=n=>n+'人（'+Math.round(n*100/m.visitors)+'%）'
        row.append(node('p',m.name+'　'+m.visitors+'人'+(m.post?'':' ／ 応募 '+percent(m.applied)+' ／ 予約 '+percent(m.booked))))
      }
      row.append(btn('第'+v.revision+'版を下書きに復元',()=>restore(v.settings)));panel.append(row)
    }
    return panel
  }
  function checks(){
    const area=node('div',null,'route-tests')
    const result=node('div')
    area.append(btn('全分岐を自動テスト',()=>{
      result.replaceChildren()
      for(const msg of ruleIssues(draft))result.append(node('p',msg,'extra-error'))
      const all=intakePlan(draft)
      const plan=all.map(x=>x.id?x:{...x,choices:[{age:String(draft.ageGate?.minAge??Math.min(25,draft.ageGate?.maxAge??25)),name:'応募者サンプル',station:'練習駅'}[x.key]]})
      const tests=rehearsal(draft)
      for(const t of tests)if(t.q&&t.ok){
        const path=examplePath(plan.filter(x=>(x.after==='confirm')===(t.q.after==='confirm')),t,draft.faqs)
        t.ok=path.ok;t.steps=path.steps;t.reason=path.reason
      }
      result.append(node('strong','条件例の確認　'+tests.filter(t=>t.ok).length+' / '+tests.length+' 件'),hint('分岐ごとに回答例で判定します。条件の組み合わせは模擬LINEで確認してください。'))
      for(const t of tests){
        const line=node('div',null,'route-test')
        line.append(node('span',(t.ok?'確認済み　':'要確認　')+t.label+'　'+(t.sample??t.reason??'条件を見直してください。')))
        if(t.q){
          if(t.steps&&t.q.after!=='confirm')line.append(btn(t.ok?'この経路を体験':'手前から確認',()=>practice({steps:t.steps,tags:t.tags??[]})))
          else if(!t.ok)line.append(btn('手動で確認',()=>practice()))
          line.append(btn('条件を編集',()=>redraw(t.q)))
        }
        result.append(line)
      }
      if(!tests.length)result.append(hint('追加質問に分岐を設定すると判定例が表示されます。'))
      result.append(btn('模擬LINEで試す',()=>practice()))
    }),result)
    return area
  }
  return {question,faqPanel,report,checks}
}
