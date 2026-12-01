import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sharedCalendarId,calendarSettingsUrl} from '../public/interview/google-picker.mjs'
const id='test-calendar@group.calendar.google.com'
test('スマホからコピーしたGoogleカレンダーの個別設定URLとIDを正規化できる',()=>{
  assert.equal(sharedCalendarId(' '+id+' '),id)
  assert.equal(sharedCalendarId(calendarSettingsUrl(id)),id)
  assert.equal(sharedCalendarId('https://calendar.google.com/calendar/u/1/r/settings/calendar/'+encodeURIComponent(id)),id)
  assert.equal(sharedCalendarId('https://calendar.google.com/calendar/u/2/r/settings/calendar/'+encodeURIComponent(btoa(id))),id)
  for(const invalid of ['primary','user@example.test','https://calendar.google.com/calendar/u/0/r/settings','https://example.test/calendar/u/0/r/settings/calendar/'+btoa(id),'https://calendar.google.com.evil.test/calendar/u/0/r/settings/calendar/'+btoa(id),'https://calendar.google.com/calendar/u/0/r/settings/calendar/'+btoa('private@example.test')])assert.equal(sharedCalendarId(invalid),null)
})

test('メインカレンダーは取得済みアカウントを設定ページへ案内し、手入力は連携済IDだけ許可する',()=>{
  const main='store-owner@example.test'
  const url=new URL(calendarSettingsUrl(main))
  assert.equal(url.origin,'https://calendar.google.com')
  assert.equal(url.searchParams.get('authuser'),main)
  assert.equal(sharedCalendarId(main),null)
  assert.equal(sharedCalendarId(main,main),main)
  assert.equal(sharedCalendarId(url.href,main),main)
  assert.equal(sharedCalendarId('another@example.test',main),null)
  assert.equal(sharedCalendarId('primary',main),null)
})
