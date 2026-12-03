export type UnblockSettings={mode:'same'|'custom'|'off';greeting:string;name:string;station:string;age:string;thanks:string}
export type IntakeSettings={greeting:string;name:string;station:string;age:string;thanks:string;confirm:string;reminder:string;faqUrl:string;mapUrl:string;reminder3h:boolean;ageGate?:{minAge?:number;maxAge?:number;holdMessage:string};unblock?:UnblockSettings}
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
