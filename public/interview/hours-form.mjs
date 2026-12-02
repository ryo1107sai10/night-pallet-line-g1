import {clockLabel,interval,timeOptions,scheduleLabel,deriveInterviewHours} from './hours.mjs'

const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n}
function field(name,title,choices=[]){
  const label=el('label',title,'field'),select=el('select')
  select.name=name
  select.replaceChildren(...choices.map(([value,text])=>new Option(text,String(value))))
  label.append(select)
  return [label,select]
}
const timeChoices=values=>values.map(value=>[value,scheduleLabel(value)])
const buffers=[0,30,60,90,120].map(value=>[value,value===0?'なし':value%60===0?(value/60)+'時間':value+'分'])
export function createHoursEditor(hours,business={}){
  const root=el('div',null,'stack hours-editor')
  const [openLabel,open]=field('business_open','開店時間',[['','開店時間を選択'],...timeChoices(timeOptions(0,1440))])
  const [closeLabel,close]=field('business_close','閉店時間')
  const [beforeLabel,before]=field('before_open','開店前の受付時間',buffers)
  const [afterLabel,after]=field('after_close','閉店後の受付時間',buffers)
  const [modeLabel,mode]=field('hours_mode','面接受付時間の設定方法',[['business','営業時間から自動設定（おすすめ）'],['manual','受付時間を個別指定']])
  const [startLabel,start]=field('start','受付開始（手動）',timeChoices(timeOptions(0,1440)))
  const [endLabel,end]=field('end','受付終了（手動）')
  const row=(...items)=>{const div=el('div',null,'time-fields');div.append(...items);return div}
  const businessFields=el('div',null,'stack')
  businessFields.append(el('h3','店舗の営業時間'),el('p','営業時間から面接受付時間を自動計算します。余裕時間の初期値は開店前・閉店後ともに1時間で、店舗ごとに調整できます。','field-hint'),row(openLabel,closeLabel),row(beforeLabel,afterLabel),el('p','24:00以降は翌日です。例：26:00＝翌2:00。','field-hint'))
  const manual=row(startLabel,endLabel)
  const preview=el('p',null,'interview-hours-preview');preview.setAttribute('role','status');preview.setAttribute('aria-live','polite')
  const saved=el('p','現在の受付時間：'+scheduleLabel(hours.start)+'〜'+scheduleLabel(hours.end),'field-hint')
  root.append(businessFields,modeLabel,manual,saved,preview)
  mode.value=business.mode==='business'?'business':'manual'
  open.value=business.open==null?'':String(business.open)
  before.value=String(business.before??60)
  after.value=String(business.after??60)
  start.value=String(hours.start);start.required=true;end.required=true
  function closing(preferred=''){
    const choices=open.value===''?[]:timeOptions(Number(open.value)+interval,Number(open.value)+1440,true)
    close.replaceChildren(new Option('閉店時間を選択',''),...timeChoices(choices).map(([value,text])=>new Option(text,String(value))))
    if(preferred!==''&&choices.includes(Number(preferred)))close.value=String(preferred)
    else close.value=''
    close.disabled=open.value===''
  }
  function closingManual(preferred){
    const options=timeOptions(Number(start.value)+interval,Number(start.value)+1440,true)
    end.replaceChildren(...timeChoices(options).map(([value,text])=>new Option(text,String(value))))
    end.value=String(options.includes(Number(preferred))?Number(preferred):options.at(-1))
  }
  function sync(){
    const auto=mode.value==='business'
    manual.hidden=auto;start.disabled=auto;end.disabled=auto
    open.required=auto||close.value!==''
    close.required=auto||open.value!==''
    if(auto){
      if(open.value===''||close.value===''){preview.textContent='開店時間と閉店時間を選ぶと受付時間が自動表示されます。';return}
      const choice=deriveInterviewHours({open:Number(open.value),close:Number(close.value),before:Number(before.value),after:Number(after.value)})
      preview.textContent='面接受付時間（自動）：'+scheduleLabel(choice.start)+'〜'+scheduleLabel(choice.end)
      if(choice.start===0&&choice.end===1440)preview.textContent+='（24時間）'
    }else preview.textContent='面接受付時間（手動）：'+scheduleLabel(Number(start.value))+'〜'+scheduleLabel(Number(end.value))
  }
  closing(business.close==null?'':String(business.close));closingManual(hours.end);sync()
  open.onchange=()=>{const current=close.value;closing(current);if(open.value!=='')mode.value='business';else mode.value='manual';sync()}
  close.onchange=()=>{if(open.value!==''&&close.value!=='')mode.value='business';sync()}
  before.onchange=after.onchange=mode.onchange=sync
  start.onchange=()=>{closingManual(end.value);sync()}
  end.onchange=sync
  return root
}
export function hoursPayload(fields,revision,holidays){
  const mode=fields.hours_mode==='business'?'business':'manual'
  const a=fields.business_open,b=fields.business_close
  const business=a!==undefined&&a!==''&&b!==undefined&&b!==''?{
    open:Number(a),close:Number(b),before:Number(fields.before_open??60),after:Number(fields.after_close??60)
  }:undefined
  const common={revision,...(holidays===undefined?{}:{holidays_closed:holidays})}
  if(mode==='business'){
    if(!business)throw new Error('営業時間の開店・閉店時刻を指定してください。')
    return {...common,mode,business}
  }
  return {...common,mode,start:Number(fields.start),end:Number(fields.end),...(business?{business}: {})}
}
export function configureHours(form,hours,business){
  const target=form.querySelector('.hours-editor-host')
  target.replaceChildren(createHoursEditor(hours,business??{}))
}
