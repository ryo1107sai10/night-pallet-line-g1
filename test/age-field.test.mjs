import assert from 'node:assert/strict'
import {test} from 'node:test'
import {ageValues,isAgeLabel,isAgeSelectField,lineAgeMessageUrl} from '../public/interview/age-field.mjs'

test('年齢欄は共通の選択肢を使い、管理者が作った選択肢・他の質問は保持する',()=>{
  assert.equal(ageValues.length,120)
  assert.deepEqual(ageValues,Array.from({length:120},(_,i)=>String(i+1)))
  for(const label of ['年齢','ご年齢','年齢（歳）',' 年齢 (歳) ']){
    assert.equal(isAgeLabel(label),true)
    for(const kind of ['text','long'])assert.equal(isAgeSelectField({label,kind}),true)
    for(const kind of ['choice','checkbox'])assert.equal(isAgeSelectField({label,kind}),false)
  }
  for(const label of ['お名前','最寄駅','その他の年齢について'])assert.equal(isAgeSelectField({label,kind:'text'}),false)
})

test('年齢選択から指定された公式LINEへ数字のみを戻せる',()=>{
  const chat='https://line.me/R/oaMessage/%40qa'
  for(const age of ['1','25','120'])assert.equal(lineAgeMessageUrl(chat,age),chat+'/?'+age)
  for(const value of ['','0','121','25歳','abc'])assert.equal(lineAgeMessageUrl(chat,value),'')
  assert.equal(lineAgeMessageUrl('https://line.me/R/nv/chat','25'),'')
})
