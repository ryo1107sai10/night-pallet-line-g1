// The platform API must receive JSON for all mutations, including empty actions.
export async function platformApi(path,method = 'GET',data,idem) {
  const headers = {}
  if (method !== 'GET') headers['Content-Type'] = 'application/json'
  if (idem) headers['Idempotency-Key'] = idem
  const response = await fetch('/api/v1/platform'+path,method==='GET' ? {} : {
    method,headers,body:data === undefined ? '{}' : JSON.stringify(data),
  })
  const result = await response.json()
  if (response.status===401) location.replace('/platform/')
  if (!response.ok) throw new Error(result.message ?? '操作に失敗しました。')
  return result
}
