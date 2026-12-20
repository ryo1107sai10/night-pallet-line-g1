type Definition={purpose:string;channel:string;trigger:string;triggerTag?:string;nodes:{type:string}[]}
export const pendingTrigger:'first_unbooked'
export function comparePublished(g:Definition,other:Definition):boolean
export function pendingCandidate(g:Definition):boolean
export function safeReminder(g:Definition):boolean
export function messageTiming(g:Definition):string[]
