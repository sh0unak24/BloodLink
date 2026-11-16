// Browser-safe shared validation. Keep this module free of server dependencies.
import {locationError} from './location.mjs';
export const groups=['A+','A-','B+','B-','AB+','AB-','O+','O-'];
export const requesterTypes=Object.freeze({individual:'Individual',hospital:'Hospital',blood_bank:'Blood bank'});
const controls=/[\p{Cc}\p{Cs}]/u;
export function phoneError(value){return typeof value==='string'&&/^[0-9]{10}$/.test(value)?'':'Enter exactly 10 digits, without a country code, spaces or symbols.';}
export function unitsRequiredError(value){
 const units=typeof value==='number'?value:typeof value==='string'&&/^\d+$/.test(value.trim())?Number(value):NaN;
 return Number.isInteger(units)&&units>0&&units<=2147483647?'':'Enter the number of units needed as a positive whole number.';
}
export function emailError(value){
 if(typeof value!=='string'||value.length>254||controls.test(value))return 'Enter a valid email address.';
 const email=value.trim();const parts=email.split('@');
 if(parts.length!==2)return 'Enter a valid email address with one @ symbol.';
 const [local,domain]=parts;
 if(!local||local.length>64||!domain||domain.length>253||local.startsWith('.')||local.endsWith('.')||local.includes('..')||! /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+$/.test(local))return 'Enter a valid email address.';
 const labels=domain.split('.');
 if(labels.length<2||labels.some(label=>! /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))||! /^[A-Za-z]{2,63}$/.test(labels.at(-1)))return 'Enter an email address with a valid dotted domain.';
 return '';
}
export function passwordError(value){
 if(typeof value!=='string'||value.length<6||value.length>128)return 'Use a password with 6–128 characters.';
 if(controls.test(value))return 'Passwords cannot contain control characters.';
 if(!/[\p{P}\p{S}]/u.test(value))return 'Include at least one special character, such as !, @ or #.';
 return '';
}
function textError(value,key){const label={name:'Name',city:'City',locality:'Locality',hospital:'Hospital / blood bank'}[key]||key;const max=key==='hospital'?150:100;if(typeof value!=='string'||controls.test(value)||value.length>1000||value.trim().length<2||value.trim().length>max||!/[\p{L}\p{N}]/u.test(value))return `${label} must contain 2–${max} characters and no control characters.`;return '';}
export function validateFields(data,fields){const errors={};const input=data&&typeof data==='object'?data:{};for(const field of fields){let message='';if(['name','city','locality','hospital'].includes(field))message=textError(input[field],field);else if(field==='phone')message=phoneError(input.phone);else if(field==='email')message=emailError(input.email);else if(field==='password'||field==='newPassword')message=passwordError(input[field]);else if(field==='blood'&&!groups.includes(input.blood))message='Choose a valid blood group.';else if(field==='requester_type'&&(typeof input.requester_type!=='string'||!Object.hasOwn(requesterTypes,input.requester_type)))message='Choose Individual, Hospital or Blood bank.';else if(field==='units_required')message=unitsRequiredError(input.units_required);else if(field==='location')message=locationError(input);else if(field==='consent'&&input.consent!==true)message='Please agree to donor alerts and contact sharing.';else if(field==='available'&&typeof input.available!=='boolean')message='Choose whether you are available for alerts.';if(message)errors[field]=message;}return errors;}
export function validateDonor(data){return validateFields(data,['name','email','password','phone','blood','city','locality','consent','location']);}
export function validateRequesterAccount(data){return validateFields(data,['name','email','password']);}
export function validateRequest(data){const errors=validateFields(data,['requester_type','hospital','blood','units_required','phone','city','locality']);const location=locationError(data,{required:true});if(location)errors.location=location;return errors;}
export function validateProfile(data){return validateFields(data,['name','email','phone','blood','city','locality','available','location']);}
export class ValidationError extends Error{constructor(fields,status=400,message='Please check the highlighted fields.'){super(message);this.fields=fields;this.status=status;}}
export function requireValid(fields){if(Object.keys(fields).length)throw new ValidationError(fields);}
