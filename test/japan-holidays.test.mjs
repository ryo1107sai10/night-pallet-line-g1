import {test} from 'node:test'
import assert from 'node:assert/strict'
import {japaneseHolidayStatus,parseOfficialHolidays} from '../dist/japan-holidays.js'
test('内閣府の祝日データで祝日・振替休日・国民の休日を含めて受付不可と判定する',async()=>{
  for(const date of ['2026-05-06','2026-09-22','2027-01-01','2027-03-22'])assert.equal(await japaneseHolidayStatus(date),'holiday')
  for(const date of ['2026-09-24','2027-01-02','2027-03-23'])assert.equal(await japaneseHolidayStatus(date),null)
  assert.throws(()=>parseOfficialHolidays('unexpected'))
  const incomplete=parseOfficialHolidays('国民の祝日・休日月日,国民の祝日・休日名称\n2028/1/1,元日\n2028/11/23,勤労感謝の日')
  assert.equal(incomplete.has(2028),false)
})
