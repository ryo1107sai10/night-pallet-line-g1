import type {IntakeSettings,IntakeQuestion,IntakeRoute,IntakeFAQ,intakePlan} from './interview-intake-template.mjs'
type Item=ReturnType<typeof intakePlan>[number]
export function ruleIssues(s:IntakeSettings):string[]
export function tagReferences(s:IntakeSettings):string[]
export function decision(item:IntakeQuestion&{key?:string},raw:string,previous?:Record<string,string>,tags?:string[],faqs?:IntakeFAQ[]):{kind:'handoff'|'retry'|'faq'|'answer';reason?:string;reply?:string;route?:IntakeRoute;index?:number;value?:string}
export function respondents(plan:Item[],answers:Record<string,string>):Record<string,string>
export function seek(plan:Item[],progress:{answers:Record<string,string>;skipped?:string[]},from?:Item,route?:IntakeRoute):{item?:Item;skipped:string[];prefix:string[]}
export function takeAnswer(plan:Item[],progress:{answers:Record<string,string>},item:Item,raw:string,tags:string[],faqs?:IntakeFAQ[]):Omit<ReturnType<typeof decision>,'kind'>&{kind:'handoff'|'retry'|'faq'|'answer'|'end'|'detail'}
