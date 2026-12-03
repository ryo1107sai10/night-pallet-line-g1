import assert from 'node:assert/strict'
import {test} from 'node:test'
import {parseReportedAge,isAgeLabel,isAgeInputField,lineAgeMessageUrl} from '../public/interview/age-field.mjs'
import {normalizeAnswer} from '../public/studio/interview-intake-template.mjs'
import {parseReportedAge as branchAge} from '../public/studio/engine.mjs'

test('年齢欄だけを自由入力にし、他の質問とチェックボックスは保持する',()=>{
  for(const label of ['年齢','ご年齢','年齢（歳）',' 年齢 (歳) ','年齢（才）','年齢(さい)']){
    assert.equal(isAgeLabel(label),true)
    for(const kind of ['text','long','choice'])assert.equal(isAgeInputField({label,kind}),true)
    assert.equal(isAgeInputField({label,kind:'checkbox'}),false)
  }
  for(const label of ['お名前','最寄駅','その他の年齢について','年齢層'])assert.equal(isAgeInputField({label,kind:'text'}),false)
})

test('現在年齢の明確な表記をすべて共有の正規化処理で扱う',()=>{
  const variants=['25','２５','25歳','25才','25さい','25サイ','２５ｻｲ','25 歳','25歳です。','25才です！','２５さいです！','25歳です😊','二十五歳','二十五才です','二五歳','廿五歳','満25歳','現在25歳です','年齢：２５歳','現在のご年齢は25歳です','25でございます','にじゅうごさい','ニジュウゴサイ','私は25歳です','25歳です🙇‍♀️']
  for(const raw of variants){
    assert.equal(parseReportedAge(raw),25,raw)
    assert.equal(branchAge(raw),25,raw)
    assert.equal(normalizeAnswer('age',raw),'25',raw)
  }
  for(const [raw,n] of [['はたち',20],['ハタチです',20],['二十歳',20],['一歳',1],['百二十歳',120],['一百一十歳',110],['一二〇才',120],['零',null]]){
    assert.equal(parseReportedAge(raw),n,raw)
  }
  for(let age=1;age<=120;age++)for(const suffix of ['','歳','才','さい','サイ','歳です。']){
    assert.equal(parseReportedAge(String(age)+suffix),age)
    assert.equal(parseReportedAge(String(age).replace(/[0-9]/g,d=>String.fromCharCode(d.charCodeAt(0)+0xfee0))+suffix),age)
  }
})

test('曖昧な年齢、範囲、生年月日、複数数字、その他の文章から推測しない',()=>{
  for(const raw of ['','0','０歳','121','125歳','-25歳','+25','25.5','25歳半','20〜25歳','20-25','今年25歳','来月25歳','25歳か26歳','2001年生まれ','2001/12/25','2001-12-25','電話09012345678','25歳？','25くらい','25以上','25歳未満','よろしくお願いします','abc25','25歳と18歳','2 5','九十九百','一百二十一歳','25歳よろしく','1e2',null,undefined,{},NaN,Infinity,25.5]){
    assert.equal(parseReportedAge(raw),null,String(raw))
    assert.equal(branchAge(raw),null,String(raw))
  }
})

test('以前の年齢ページでも、入力した有効な年齢だけを指定の公式LINEに戻す',()=>{
  const chat='https://line.me/R/oaMessage/%40qa'
  for(const [raw,n] of [['1',1],['２５さいです！',25],['120',120]])assert.equal(lineAgeMessageUrl(chat,raw),chat+'/?'+n)
  for(const value of ['','0','121','25〜29歳','abc'])assert.equal(lineAgeMessageUrl(chat,value),'')
  assert.equal(lineAgeMessageUrl('https://line.me/R/nv/chat','25'),'')
})
