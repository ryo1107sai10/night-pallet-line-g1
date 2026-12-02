// Only restore the fields the operator actually changed. Never overwrite a
// concurrent update silently or retry a rejected mutation automatically.
const baseline=(kind,state)=>kind==='features'?state.features??{}:kind==='eligibility'?{verified:!!state.eligible_at,reference:''}:{
  contract:!!state.contract_active,enabled:!!state.auto_enabled,monthly_limit:state.monthly_limit,reason:''
}
export function setupDraft(kind,state,data){
  if(!['features','eligibility','automation'].includes(kind))return null
  const before=baseline(kind,state)
  const values=Object.fromEntries(Object.entries(data).filter(([key,value])=>key!=='revision'&&Object.hasOwn(before,key)&&before[key]!==value))
  return {storeId:state.id,kind,values}
}
export function compareDraft(draft,latest){
  const current=baseline(draft.kind,latest)
  return Object.entries(draft.values).map(([key,intended])=>({key,intended,current:current[key]}))
}
export function restoreDraft(form,draft){
  for(const [key,value] of Object.entries(draft.values)){
    const control=form.elements[key];if(!control||control.disabled)continue
    if(control.type==='checkbox')control.checked=value===true
    else control.value=String(value??'')
  }
}
