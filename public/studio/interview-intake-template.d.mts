export type UnblockSettings={mode:'same'|'custom'|'off';greeting:string;name:string;station:string;age:string;thanks:string}
export type QuestionSlot='greeting'|'name'|'station'|'age'|'thanks'|'confirm'
export type IntakeCondition={field:string;op:'exact'|'contains'|'prefix'|'suffix'|'alias'|'gte'|'lte'|'eq';values:string[]}
export type IntakeRoute={label:string;join:'all'|'any';conditions:IntakeCondition[];exclude?:string[];reply?:string;ask?:string;add?:string;remove?:string;trigger?:boolean;next:string}
export type IntakeFAQ={keys:string[];reply:string}
export type IntakeQuestion={after:QuestionSlot;text:string;id?:string;mode?:'free'|'choice'|'both'|'message';choices?:string[];routes?:IntakeRoute[];priority?:boolean;fallback?:'retry'|'next'|'handoff'}
export type IntakeSettings={faqs?:IntakeFAQ[];questions?:IntakeQuestion[];greeting:string;name:string;station:string;age:string;thanks:string;confirm:string;reminder:string;faqUrl:string;mapUrl:string;reminder3h:boolean;ageGate?:{minAge?:number;maxAge?:number;holdMessage:string};unblock?:UnblockSettings}
export const defaultAgeGate:Readonly<{maxAge:number;holdMessage:string}>
export const intakeTemplate:Readonly<IntakeSettings>
export function unblockSettings(settings:IntakeSettings):UnblockSettings
export const consentPrompt:string
export function intakeVariable(body:string,values:Partial<Record<'name'|'store'|'booking',string>>):string
export function normalizeAnswer(stage:string,raw:unknown):string|null

export function validIntakeAgeGate(gate:unknown):boolean
export function matchesIntakeAgeGate(gate:unknown,age:unknown):boolean
export function intakeAgeLabel(gate:{minAge?:number;maxAge?:number}):string
export function isIntakeAgeSelection(phrase:unknown):boolean
export const intakeFreeAgeHint:string
export function intakeAgeQuestion(body:string):string
export const intakeAgeRetry:string
export const intakeAgeReview:string
export const questionSlots:readonly ['greeting','name','station','age','thanks','confirm']
export const maxExtraQuestions:number
export const postQuestionStart:string
export const postQuestionDone:string
export const linkHeading:string
export function questionError(text:string):string
export function intakePlan(settings:IntakeSettings):(IntakeQuestion&{key:string})[]
export function intakeConsent(settings:IntakeSettings):string
export function questionPrompt(item:IntakeQuestion&{key:string},plan:ReturnType<typeof intakePlan>,messages:IntakeSettings|UnblockSettings,values:Partial<Record<'store'|'name',string>>):string
