export const minimumAge:number
export const maximumAge:number
export const ageValues:readonly string[]
export function isAgeLabel(value:unknown):boolean
export function isAgeSelectField(field:unknown):boolean
export function populateAgeSelect<T extends HTMLSelectElement>(select:T):T
export function lineAgeMessageUrl(chat:unknown,age:unknown):string
